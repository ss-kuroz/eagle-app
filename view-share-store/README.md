# eagle-view-share-store

Kho file của **View Share** trên server, thay cho R2. Plugin Eagle upload thẳng vào
đây qua Tailscale. PC và server cùng LAN nên Tailscale đi trực tiếp: đo được ~334 Mbit/s,
trong khi upload từ PC lên Cloudflare chỉ ~1,5 Mbit/s. Worker `eagle-view-share` đọc kho
qua Workers VPC service `eagle-view-share-store` (Cloudflare Tunnel → `127.0.0.1:8791`)
để phục vụ người xem.

- Node 22, không dependency. `server.mjs` (HTTP) + `lib/store.mjs` (đĩa).
- Nghe `127.0.0.1:8791` (cho VPC) và `<IP Tailscale>:8791` (cho plugin); không có cổng
  public. Mọi route cần `Authorization: Bearer <EAGLE_VIEW_SHARE_TOKEN>`.
- **Realtime** (`lib/live.mjs` + `lib/ws.mjs`, WebSocket tự viết, không dependency): status
  quay/chụp, ghi chú item, Sync view và tin báo manifest đổi. Worker kiểm quyền xem rồi chuyển thẳng
  socket của viewer vào `/internal/live/<id>` qua VPC; mọi tin nhắn chạy trên kuro. Status,
  ghi chú sửa trên web và chủ sync lưu ở `shares/<id>/live.json` (xoá cùng share); lời xin làm chủ chỉ trong RAM.
  Ghi manifest hoặc ngừng share thì hub báo ngay cho viewer đang mở share đó.
- `PUT /api/admin/shares/<id>/production` nhận `{ production: true | false }` để cập nhật
  riêng chế độ sản xuất, giữ nguyên file, mật khẩu và các tùy chọn khác.
- Chỉ share có `options.production === true` mới cho đổi trạng thái, nhập trạng thái
  và đồng bộ tag. Tắt tùy chọn sẽ giữ lại dữ liệu cũ và tạm dừng hàng chờ trạng thái.
- `POST /api/admin/shares/<id>/live/import` `{ statuses }`: nhập status (không ghi đè).
- `GET /api/admin/shares/<id>/eagle-sync` → `{ notes, statuses }`: mọi thứ sửa trên web chưa vào
  Eagle (plugin hỏi mỗi lượt); `POST …/eagle-sync/ack` `{ notes: [...], statuses: [{ item, at, ok }] }`.
  Status ↔ tag `Đã làm`/`Tạm hoãn`: manifest mới có tag khác (sửa trong Eagle) thì status theo Eagle,
  trừ item còn chờ ghi vào Eagle. Ghi chú có `eagleBase`; plugin báo `conflict` thay vì ghi đè.
- `GET /api/admin/shares/<id>/notes` → `{ notes: [{ item, text, at }] }`: ghi chú sửa trên web
  chưa vào Eagle; `POST …/notes/ack` `{ acks: [{ item, at, ok }] }` sau khi plugin ghi vào
  annotation (`ok: false` = item không còn). Manifest mới có annotation khớp thì kho bỏ lớp phủ.
- Dữ liệu ở `/var/lib/eagle-view-share/shares/<id>/{manifest.json,i/…}`, file đang upload
  ở `tmp/` (rename nguyên tử khi xong, file bỏ dở > 24 h bị dọn). Kho từ chối upload
  (507) khi đĩa trống < 5 GiB.
- Danh sách route nằm ở đầu `server.mjs`.

## Deploy / chạy

```powershell
node scripts/deploy.mjs          # scp + cài unit + /etc/eagle-view-share-store.env + health check
node scripts/deploy.mjs --force-restart
npm test                         # test kho (không cần server)
```

Chạy local để test cùng `wrangler dev`:

```powershell
$env:TOKEN="local-test-token-0123456789"; $env:STORE_ROOT=".temp/store"; $env:MIN_FREE_BYTES="0"; node server.mjs
```

Trên server: `systemctl status eagle-view-share-store`, `journalctl -u eagle-view-share-store`.
Ghi chú vận hành nằm ở tài liệu vận hành riêng (ngoài repo).
