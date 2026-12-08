/**
 * live-sync.js — giữ các share bật Live sync khớp với folder trong Eagle khi máy đang
 * mở Eagle (plugin View Share chạy ở chế độ background service).
 *
 * Contract:
 *   createLiveSync({ eagle, pub, es, getApi, getBins, tmpBase, withLock, onState,
 *                    intervalMs }) → { setShares(list), tick(), start(), stop(),
 *                                      resetLibrary(), state() }
 *
 * Mỗi `intervalMs` (mặc định 15 s): chụp snapshot các folder đang theo dõi (chỉ share
 * của library đang mở), băm (es.signature). Lần đầu sau khi mở Eagle luôn đồng bộ một
 * lần (bắt kịp thay đổi lúc Eagle tắt). Sau đó chỉ publish khi chữ ký đổi VÀ giữ nguyên
 * qua hai lượt liên tiếp — tránh upload dở khi đang import/sửa hàng loạt. Publish chạy
 * qua withLock để không đụng publish tay. Lỗi giữ lại theo share, không dừng vòng lặp.
 *
 * Ghi chú web → Eagle: mỗi lượt, với MỌI share của library đang mở (kể cả không bật live
 * sync), lấy ghi chú người xem sửa trên web (api.notes), ghi vào annotation của item rồi
 * xác nhận (api.ackNotes). Chạy trước khi chụp snapshot nên annotation mới đi vào lần
 * publish kế tiếp; kho thấy manifest khớp thì bỏ lớp phủ ghi chú.
 */
"use strict";

const createLiveSync = ({ eagle, pub, es, getApi, getBins, tmpBase, withLock, onState = () => {}, intervalMs = 15000 }) => {
  let watched = []; // share đang theo dõi
  let local = []; // mọi share của library đang mở (nhận ghi chú từ web)
  let noteError = null; // lỗi ghi chú gần nhất (hiện trong trạng thái)
  const published = new Map(); // shareId → chữ ký đã publish
  const pending = new Map(); // shareId → chữ ký thấy ở lượt trước (chờ ổn định)
  const status = new Map(); // shareId → { at, ok, msg, syncing }
  let timer = null;
  let ticking = false;

  const state = () => ({ watched: watched.map((s) => s.id), status: new Map(status), noteError });
  const emit = () => onState(state());

  const libMatch = (s) => es.sameLibrary(s.source, eagle);

  const setShares = (list) => {
    local = list.filter((s) => !s.orphan && s.source?.folderId && libMatch(s));
    watched = list.filter((s) => !s.orphan && s.options?.liveSync && s.source?.folderId && libMatch(s));
    const ids = new Set(watched.map((s) => s.id));
    for (const m of [published, pending, status]) for (const k of [...m.keys()]) if (!ids.has(k)) m.delete(k);
    emit();
  };

  const syncOne = async (share, api) => {
    const opts = es.optsOfShare(share, {});
    const snap = await es.snapshotFolder(eagle, share.source.folderId, { subfolders: opts.subfolders });
    snap.title = es.titleFor(share, snap.source.folderName);
    const sig = es.signature(snap);
    if (published.get(share.id) === sig) return;
    // Lần đầu: đồng bộ ngay. Về sau: đợi chữ ký ổn định một lượt.
    if (published.has(share.id) && pending.get(share.id) !== sig) {
      pending.set(share.id, sig);
      status.set(share.id, { ...(status.get(share.id) || {}), msg: "có thay đổi, chờ ổn định…" });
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

  /** Ghi chú web của một share → annotation trong Eagle. → số ghi chú đã ghi. */
  const pullNotes = async (share, api) => {
    const notes = await api.notes(share.id);
    if (!notes.length) return 0;
    const acks = [];
    for (const n of notes) {
      const item = await eagle.item.getById(n.item);
      if (!item || item.isDeleted) {
        acks.push({ item: n.item, at: n.at, ok: false });
        continue;
      }
      if ((item.annotation || "") !== n.text) {
        item.annotation = n.text;
        await item.save();
      }
      acks.push({ item: n.item, at: n.at, ok: true });
    }
    await api.ackNotes(share.id, acks);
    return acks.filter((a) => a.ok).length;
  };

  const tick = async () => {
    const api = getApi();
    if (ticking || !api || (!watched.length && !local.length)) return;
    ticking = true;
    try {
      const errs = [];
      for (const share of [...local]) {
        try {
          await pullNotes(share, api);
        } catch (err) {
          errs.push(`${share.title || share.id}: ${err.message}`);
        }
      }
      if ((errs[0] || null) !== noteError) {
        noteError = errs[0] || null;
        emit();
      }
      for (const share of [...watched]) {
        try {
          await syncOne(share, api);
        } catch (err) {
          status.set(share.id, { at: Date.now(), ok: false, syncing: false, msg: err.message });
          emit();
        }
      }
    } finally {
      ticking = false;
    }
  };

  return {
    setShares,
    tick,
    start: () => {
      if (!timer) timer = setInterval(tick, intervalMs);
      tick();
    },
    stop: () => {
      clearInterval(timer);
      timer = null;
    },
    /** Đổi library: quên mọi chữ ký (share được lọc lại ở setShares). */
    resetLibrary: () => {
      published.clear();
      pending.clear();
      status.clear();
    },
    /** Đánh dấu đã publish tay (tránh live-sync upload lại ngay). */
    markPublished: (id, sig) => {
      published.set(id, sig);
      pending.delete(id);
    },
    state,
  };
};

module.exports = { createLiveSync };
