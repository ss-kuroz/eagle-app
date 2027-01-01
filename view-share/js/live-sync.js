/**
 * live-sync.js — giữ các share bật Live sync khớp với folder trong Eagle khi máy đang
 * mở Eagle (plugin View Share chạy ở chế độ background service).
 *
 * Contract:
 *   createLiveSync({ eagle, pub, es, getApi, getBins, tmpBase, withLock, onState,
 *                    intervalMs }) → { setShares(list), tick(), start(), stop(),
 *                                      resetLibrary(), state() }
 *
 * Mỗi `intervalMs` (mặc định 3 s, tự giãn khi chụp snapshot chậm — folder lớn): chụp
 * snapshot các folder đang theo dõi (chỉ share của library đang mở), băm (es.signature).
 * Lần đầu sau khi mở Eagle, hoặc share mới xuất hiện, đồng bộ ngay (bắt kịp thay đổi lúc
 * Eagle tắt). Sau đó publish khi chữ ký đổi VÀ giữ nguyên qua hai lượt liên tiếp (~3–6 s)
 * — tránh upload dở khi đang import/sửa hàng loạt. Publish chạy qua withLock để không
 * đụng publish tay. Lỗi giữ lại theo share và thử lại ở lượt sau, không dừng vòng lặp.
 *
 * Ghi chú + status web → Eagle (status = tag "Đã làm"/"Tạm hoãn" trên item): mỗi lượt, với MỌI share của library đang mở (kể cả không bật live
 * sync), lấy ghi chú người xem sửa trên web (api.notes), ghi vào annotation của item rồi
 * xác nhận (api.ackNotes). Nếu annotation trong Eagle đã bị sửa khác bản mà người sửa
 * trên web dựa vào (eagleBase) thì không ghi đè mà báo conflict. Chạy trước khi chụp
 * snapshot nên annotation mới đi vào lần publish kế tiếp; kho thấy manifest khớp thì bỏ
 * lớp phủ ghi chú.
 */
"use strict";

/** Status ↔ tag trong Eagle — trùng với STATUS_TAGS của kho (view-share-store/lib/live.mjs). */
const STATUS_TAGS = { done: "Đã làm", hold: "Tạm hoãn" };
const STATUS_TAG_SET = new Set(Object.values(STATUS_TAGS));

/** Cùng cách chuẩn hoá với kho (view-share-store/lib/live.mjs cleanNote) để so sánh được. */
const cleanNote = (s) => String(s ?? "").normalize("NFC").replace(/\r\n?/g, "\n").replace(/\s+$/, "").slice(0, 4000);

const createLiveSync = ({ eagle, pub, es, getApi, getBins, tmpBase, withLock, onState = () => {}, intervalMs = 3000 }) => {
  let watched = []; // share đang theo dõi
  let local = []; // mọi share của library đang mở (nhận ghi chú từ web)
  const noteErrors = new Map(); // shareId → lỗi web → Eagle, kể cả share không bật Live
  const published = new Map(); // shareId → chữ ký đã publish
  const pending = new Map(); // shareId → chữ ký thấy ở lượt trước (chờ ổn định)
  const status = new Map(); // shareId → { at, ok, msg, syncing }
  let timer = null;
  let running = false;
  let ticking = false;
  let cost = 0; // thời gian chụp snapshot + đọc ghi chú của lượt trước (ms)

  const state = () => ({ watched: watched.map((s) => s.id), status: new Map(status), noteErrors: new Map(noteErrors) });
  const emit = () => onState(state());

  const libMatch = (s) => es.sameLibrary(s.source, eagle);

  const setShares = (list) => {
    local = list.filter((s) => !s.orphan && s.source?.folderId && libMatch(s));
    const before = new Set(watched.map((s) => s.id));
    watched = list.filter((s) => !s.orphan && s.options?.liveSync && s.source?.folderId && libMatch(s));
    // Share vừa bật live sync (từ plugin khác / máy khác) → chạy lượt ngay, không chờ.
    if (running && watched.some((s) => !before.has(s.id))) schedule(0);
    const ids = new Set(watched.map((s) => s.id));
    const localIds = new Set(local.map(s => s.id));
    for (const id of noteErrors.keys()) if (!localIds.has(id)) noteErrors.delete(id);
    for (const m of [published, pending, status]) for (const k of [...m.keys()]) if (!ids.has(k)) m.delete(k);
    emit();
  };

  const syncOne = async (share, api) => {
    const opts = es.optsOfShare(share, {});
    const snap = await es.snapshotFolder(eagle, share.source.folderId, { subfolders: opts.subfolders });
    snap.title = es.titleFor(share, snap.source.folderName);
    const sig = es.signature(snap);
    if (published.get(share.id) === sig) {
      if (status.get(share.id)?.ok === false || pending.has(share.id)) {
        pending.delete(share.id);
        status.delete(share.id);
        emit();
      }
      return;
    }
    // Lần đầu: đồng bộ ngay. Về sau: đợi chữ ký ổn định một lượt.
    if (published.has(share.id) && pending.get(share.id) !== sig) {
      pending.set(share.id, sig);
      if (!status.get(share.id)?.error) status.set(share.id, { msg: "có thay đổi, chờ ổn định…" });
      emit();
      return;
    }
    status.set(share.id, { ...(status.get(share.id) || {}), syncing: true, msg: "đang đồng bộ…" });
    emit();
    const res = await withLock(() =>
      es.shareFolder({ eagle, pub, api, folderId: share.source.folderId, share, opts, bins: getBins(), tmpBase }),
    );
    published.set(share.id, res.signature);
    pending.delete(share.id);
    const what = res.uploaded ? `upload ${res.uploaded} file` : "không có file mới";
    status.set(share.id, { at: Date.now(), ok: true, syncing: false, msg: `${res.itemCount} item · ${what}` });
    emit();
  };

  /**
   * Ghi chú + status sửa trên web của một share → Eagle: ghi chú vào annotation, status
   * thành tag "Đã làm"/"Tạm hoãn" (gỡ tag status kia; "chưa làm" = không tag nào).
   */
  const pullFromWeb = async (share, api) => {
    const { notes = [], statuses: pending = [] } = await api.eagleSync(share.id);
    const statuses = share.options?.production === true ? pending : [];
    if (!notes.length && !statuses.length) return 0;
    const noteAcks = [];
    for (const n of notes) {
      const item = await eagle.item.getById(n.item);
      if (!item || item.isDeleted) {
        noteAcks.push({ item: n.item, at: n.at, ok: false });
        continue;
      }
      const now = cleanNote(item.annotation);
      if (now !== n.text) {
        // Annotation trong Eagle đã bị sửa khác bản mà người sửa trên web dựa vào → không ghi
        // đè, báo conflict để người dùng chọn trên web.
        if (n.eagleBase !== undefined && now !== n.eagleBase) {
          noteAcks.push({ item: n.item, at: n.at, ok: false, conflict: true, eagle: now });
          continue;
        }
        item.annotation = n.text;
        await item.save();
      }
      noteAcks.push({ item: n.item, at: n.at, ok: true });
    }
    const stAcks = [];
    for (const p of statuses) {
      const item = await eagle.item.getById(p.item);
      if (!item || item.isDeleted) {
        stAcks.push({ item: p.item, at: p.at, ok: false });
        continue;
      }
      const tags = Array.isArray(item.tags) ? item.tags : [];
      const want = tags.filter((t) => !STATUS_TAG_SET.has(t));
      if (STATUS_TAGS[p.status]) want.push(STATUS_TAGS[p.status]);
      if (want.length !== tags.length || want.some((t, i) => t !== tags[i])) {
        item.tags = want;
        await item.save();
      }
      stAcks.push({ item: p.item, at: p.at, ok: true });
    }
    await api.ackEagleSync(share.id, { notes: noteAcks, statuses: stAcks });
    return noteAcks.length + stAcks.length;
  };

  const tick = async () => {
    const api = getApi();
    if (ticking || !api || (!watched.length && !local.length)) return;
    ticking = true;
    const t0 = Date.now();
    let publishMs = 0;
    try {
      let changed = false;
      for (const share of [...local]) {
        try {
          await pullFromWeb(share, api);
          if (noteErrors.delete(share.id)) changed = true;
        } catch (err) {
          const message = err.message || String(err);
          if (noteErrors.get(share.id) !== message) {
            noteErrors.set(share.id, message);
            changed = true;
          }
        }
      }
      if (changed) emit();
      for (const share of [...watched]) {
        const p0 = Date.now();
        try {
          await syncOne(share, api);
        } catch (err) {
          status.set(share.id, { at: Date.now(), ok: false, syncing: false, msg: err.message, error: err.message || String(err) });
          emit();
        }
        if (status.get(share.id)?.at >= p0) publishMs += Date.now() - p0; // lượt có publish
      }
    } finally {
      ticking = false;
      cost = Math.max(0, Date.now() - t0 - publishMs);
    }
  };

  // Lượt kế tiếp sau khi lượt trước xong; folder lớn (snapshot chậm) thì giãn ra ≥ 4× thời gian chụp.
  function schedule(delay) {
    clearTimeout(timer);
    if (!running) return;
    timer = setTimeout(async () => {
      try {
        await tick();
      } finally {
        schedule(Math.max(intervalMs, cost * 4));
      }
    }, delay);
  }

  return {
    setShares,
    tick,
    start: () => {
      if (running) return;
      running = true;
      schedule(0);
    },
    stop: () => {
      running = false;
      clearTimeout(timer);
      timer = null;
    },
    /** Đổi library: quên mọi chữ ký (share được lọc lại ở setShares). */
    resetLibrary: () => {
      published.clear();
      pending.clear();
      status.clear();
      noteErrors.clear();
    },
    /** Đánh dấu đã publish tay (tránh live-sync upload lại ngay). */
    markPublished: (id, sig) => {
      published.set(id, sig);
      pending.delete(id);
      status.delete(id);
      emit();
    },
    state,
  };
};

module.exports = { createLiveSync };
