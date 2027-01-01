# eagle-view-share (Worker)

Phần công khai của **View Share**: trang xem `/s/<mã>` cho folder Eagle đã share. Trang mở
được trên mọi trình duyệt (điện thoại, máy tính bảng, máy tính) và người xem không cần
cài Eagle.

Trang chủ `/` công khai danh sách các thư mục đang chia sẻ, mới cập nhật trước. Mỗi thẻ
có tối đa 4 thumbnail. Khách chưa mở khóa chỉ thấy tên và đường dẫn của thư mục có mật khẩu.
Ai vào trang chủ đều có thể mở các thư mục không đặt mật khẩu.
Chỉ thư mục dùng cho sản xuất mới cho phép sửa ghi chú và đổi trạng thái.
Worker lấy danh sách qua `/internal/catalog` của kho rồi lọc quyền trước khi trả `/api/catalog`.

```
Plugin Eagle ──Tailscale (LAN ~334 Mbit/s)──▶ server: eagle-view-share-store :8791
                                                   /var/lib/eagle-view-share
Người xem ──▶ Worker eagle-view-share ──VPC service eagle-view-share-store──▶ Cloudflare Tunnel ──▶ 127.0.0.1:8791
              (edge cache cho mọi share; share có mật khẩu kiểm cookie trước)
```

- File và manifest nằm trên **server** (`../view-share-store/`), không còn dùng R2.
  Worker chỉ đọc kho qua binding `STORE` (Workers VPC service `eagle-view-share-store`,
  id `<vpc-service-id>`, tunnel `<tunnel-id>` dùng chung với
  các service khác). Upload và quản lý không đi qua Worker.
- Secret `ADMIN_TOKEN` = `EAGLE_VIEW_SHARE_TOKEN` trong root `.env`. Worker dùng nó làm
  bearer khi gọi kho và làm khoá HMAC cho cookie mật khẩu. Người xem không cần token.
- Mã share có 12 ký tự, sinh cố định từ id folder Eagle (HMAC bằng token), nên người
  không có link không đoán ra được. Ngừng share rồi share lại cùng folder vẫn ra đúng
  link cũ, kể cả khi folder đã đổi tên hay library đã chuyển chỗ. Share tạo trước bản
  này vẫn giữ mã ngẫu nhiên cũ cho tới khi bị ngừng share. Đổi token thì folder share
  mới sẽ ra mã khác. Mật
  khẩu được băm PBKDF2 ở kho và kiểm tra bằng WebCrypto ở Worker; khi mở khoá, Worker
  cấp cookie HMAC 30 ngày. Đổi mật khẩu thì mọi cookie cũ mất hiệu lực.

## Status quay/chụp

Trong Eagle, chọn folder rồi mở **View Share**. Đánh dấu **Dùng cho sản xuất** và
bấm **Share folder này** hoặc **Cập nhật share**. Với link đã chia sẻ, gạt công tắc
**Dùng cho sản xuất** ngay dưới tên trong **Các share** để lưu ngay, không phải tải lại file.
Tùy chọn được lưu riêng cho từng
share. Live sync và plugin Share folder giữ nguyên lựa chọn khi cập nhật.

Mặc định tắt, kể cả link cũ chưa đánh dấu. Khi tắt, trang ẩn bộ lọc, nút và con dấu,
vô hiệu hóa phím 1/2/3 và ngừng đồng bộ trạng thái với Eagle. Tag trong Eagle vẫn giữ
nguyên. Bật lại sẽ tiếp tục đồng bộ các thay đổi còn chờ. Sync View hoạt động ở cả hai chế độ.

Mỗi ảnh có một status: **Chưa làm** (xám, mặc định), **Đã làm** (xanh lá) và **Tạm
hoãn** (vàng). Hai status sau hiện con dấu và phủ một lớp màu tương ứng lên ảnh, ở lưới lẫn
lightbox.

- Đổi status: bấm chấm tròn ở góc ảnh trong lưới, hoặc dùng các nút ở cuối lightbox
  (phím 1/2/3). Hàng nút "Tất cả · Chưa làm · Đã làm · Tạm hoãn" dưới ô tìm kiếm lọc
  theo status và đếm số ảnh mỗi loại (bấm lại nút đang chọn để bỏ lọc).
- **Đồng bộ với Eagle bằng tag**: "Đã làm" → tag `Đã làm`, "Tạm hoãn" → tag `Tạm hoãn`,
  "Chưa làm" = không có tag nào trong hai tag đó. Đổi trên web: plugin View Share (chạy
  nền) gắn/gỡ tag trên item sau ~3 s (Eagle đang tắt thì chờ tới lần mở). Gắn/gỡ tag
  trong Eagle: live sync publish, web đổi status theo. Hai tag này bị ẩn khỏi thanh tag
  trên web (đã có hàng nút status). Cùng đổi một item ở hai bên: lần đổi sau thắng.
- Lưu trên kuro (`shares/<id>/live.json` của kho, xem `../view-share-store`): status hiện
  tại + hàng chờ ghi vào Eagle (`statusPending`). Ngừng share thì xoá; share lại cùng
  folder vẫn ra link cũ và status lấy lại từ tag trong Eagle.
- Realtime: `GET /api/view/<id>/live` — Worker kiểm quyền xem rồi chuyển thẳng WebSocket
  tới hub trên kho qua VPC (1 request Worker mỗi lần nối; mọi tin nhắn sau đó chạy trên
  kuro). Đổi status cũng đi qua WebSocket. Chấm cạnh tiêu đề xanh là đang nối realtime;
  mất mạng thì tự nối lại và nhận snapshot mới.
- Vào share lần đầu phải nhập tên (không trùng tên người đang xem); tên lưu trong trình
  duyệt, đổi được trong menu Sync view. Mọi thay đổi hiện tên người làm.
- Ai mở được share (đã nhập mật khẩu nếu có) thì đổi được status. Muốn giới hạn người
  sửa thì đặt mật khẩu cho share.

## Lọc theo tag (đi sâu dần)

- Hàng tag dưới thanh status chỉ hiện tag của các ảnh đang thấy trên lưới, kèm số ảnh còn
  lại nếu chọn thêm tag đó; tag mà mọi ảnh còn lại đều có thì mờ và nằm cuối.
- Bấm một tag → lưới chỉ còn ảnh có tag đó, hàng tag chỉ còn các tag mà những ảnh này có.
  Bấm tiếp để thu hẹp tiếp tới khi hết tag để chọn.
- Các tag đã chọn đứng đầu theo thứ tự chọn (`A › B › C`); bấm một tag để bỏ riêng tầng
  đó, "Bỏ hết" để bỏ tất cả. Nhiều tag thì hàng thu gọn còn 2 dòng, có nút "Xem hết".

## Ghi chú (đồng bộ với Eagle)

Ghi chú của một item chính là ô **annotation** của item đó trong Eagle. Khi tắt
**Dùng cho sản xuất**, người xem chỉ đọc và tìm kiếm được mô tả. Các thay đổi đã lưu
trước khi tắt vẫn được đồng bộ về Eagle.

- Mở **ⓘ Chi tiết** (phím **I**) để đọc mô tả. Với link sản xuất, bấm **✎** hoặc
  phím **N** để mở ô sửa dưới ảnh. Bấm **Lưu** hoặc
  Ctrl/⌘+Enter để lưu, Esc để huỷ. Chuyển sang ảnh khác khi đang sửa thì bản nháp tự
  lưu. Chỉ khi bật chế độ sản xuất, ảnh có ghi chú mới hiện dấu ✎ trên thumbnail. Ô tìm
  kiếm tìm cả trong ghi chú.
- Sửa trên web đi qua WebSocket tới kuro, mọi thiết bị đang xem thấy ngay. Kho giữ bản
  sửa như một lớp phủ lên annotation trong manifest (`notes` trong `live.json`).
- Plugin **View Share** (chạy nền trong Eagle) mỗi ~3 s lấy ghi chú + status chưa vào
  Eagle (`GET /api/admin/shares/<id>/eagle-sync`) của mọi share thuộc library đang mở,
  ghi vào item rồi xác nhận (`POST …/eagle-sync/ack`). Dòng dưới ghi chú cho biết trạng thái:
  "chờ ghi vào Eagle" (Eagle chưa mở) → "đã vào Eagle" → "từ Eagle" khi live sync đã
  publish manifest mới và kho bỏ lớp phủ. Dấu ✎ viền đứt nghĩa là còn chờ Eagle.
- Sửa annotation trong Eagle: live sync publish như mọi thay đổi khác, web cập nhật theo.
- **Chống ghi đè ngầm**:
  - Mở ô sửa thì người khác thấy "✎ <tên> đang sửa ghi chú này…".
  - Lưu kèm bản lúc bắt đầu sửa; nếu trong lúc đó đã có người lưu bản khác, kho không
    lưu mà web hiện cả hai bản: **Dùng bản của họ**, **Gộp hai bản** (ghép rồi sửa tiếp)
    hoặc **Ghi đè bằng bản của tôi**.
  - Plugin chỉ ghi vào Eagle khi annotation trong Eagle vẫn đúng bản mà người sửa trên
    web dựa vào. Nếu trong Eagle đã có người sửa khác, plugin không ghi đè; web hiện khung
    **Xung đột với Eagle** (dấu ✎ đỏ trên lưới) để chọn **Lấy bản Eagle** hoặc **Giữ bản web**.
- Item đã bị xoá khỏi Eagle thì ghi chú web của nó bị bỏ.

## Xem ảnh to (hand tool)

Bấm hoặc chạm vào ảnh để phóng tới kích thước gốc (tối thiểu 2×) quanh điểm bấm; bấm
lần nữa để về vừa khung. Khi đang phóng, kéo chuột hoặc một ngón để di chuyển tự do; lăn
chuột hoặc chụm hai ngón để zoom. Tâm ảnh luôn nằm trong khung nên không kéo mất ảnh.

## Sync view

Cho mọi người xem theo view của một người (chủ): folder, ảnh đang mở, bộ lọc/sắp xếp/tìm
kiếm, ảnh đang ở đầu màn hình khi cuộn, zoom/pan ảnh (khớp theo điểm ảnh nên màn khác cỡ vẫn
đúng chỗ), panel ⓘ và video đang phát.

Khi cuộn hoặc kéo ảnh, trình duyệt gửi vị trí mới nhất mỗi 50 ms, kể cả khi thao tác
chưa kết thúc. Đổi mục gửi ngay. Người theo chỉ căn lại vị trí khi bộ lọc và mục không đổi.

Độ bền: lưới tải ảnh dần hay xoay màn hình thì người theo tự neo lại đúng ô; chủ mở item mà
manifest của người theo chưa có thì người theo tải manifest mới rồi áp lại. Socket chết ngầm
(đổi mạng, máy ngủ, tắt màn hình) được phát hiện bằng ping 15 s / 40 s không có phản hồi, và
ping thử ngay khi mở lại tab hay có mạng lại; nối lại xong người theo áp lại view + video của
chủ, còn chủ gửi lại view hiện tại (đổi view lúc mất mạng không bị mất).

- Người bấm **Sync view** đầu tiên làm chủ (lần đầu hỏi tên để người khác nhận ra). Người
  bấm sau sẽ theo view của chủ. **Người theo bị khoá hoàn toàn**: không bấm/chạm, cuộn,
  dùng phím hay điều khiển video được (Back của trình duyệt cũng bị kéo về view của chủ);
  chỉ còn nút sync (→ **Thôi theo** / **Xin làm chủ**) và nút **🔊 Bật tiếng** khi video
  phải phát không tiếng.
- **Video/audio phát cùng nhau**: chủ bấm play/pause, tua, đổi tốc độ là người theo làm
  tương tự. Hai bên ước lượng độ trễ qua ping. Chủ báo khi chờ tải và khi phát tiếp,
  gửi vị trí mỗi 2 s trong lúc phát. Người theo lệch quá 0,32 s thì tự tua lại
  (đang dừng thì khớp đúng khung hình). Người vào theo giữa chừng nhảy đúng vị trí hiện tại.
  Trình duyệt chặn tự phát có tiếng (hay gặp trên iPhone) thì video phát không tiếng kèm
  nhắc bấm 🔊; người theo tự pause thì nhịp 2 s kế tiếp kéo lại theo chủ.
- **Tên không được trùng** trong cùng một share (không phân biệt hoa thường, giữ dấu nên
  "An" khác "Ân"; tên của chủ đang tạm mất kết nối vẫn được giữ). Trùng thì trang hỏi tên
  khác; tên đã lưu mà bị trùng khi mở lại thì tạm hiện là "Khách …" tới khi đổi tên.
- **Xin làm chủ**: chủ hiện tại nhận thẻ thông báo realtime (nổi cả trên lightbox) để
  **Đồng ý** hoặc **Từ chối**; thẻ hết hạn sau 60 s. Đồng ý thì chủ cũ tự chuyển sang theo
  chủ mới.
- Chủ reload hay mất mạng được giữ quyền 20 s; quá hạn thì sync kết thúc. Chủ bấm
  **Dừng sync** cũng kết thúc cho mọi người.
- Chạy trên cùng WebSocket với status (hub trên kuro); giao thức ghi ở đầu
  `../view-share-store/lib/live.mjs`.

## Nén để xem nhẹ (tải về luôn là file gốc)

Plugin nén lúc publish / live sync, file gốc vẫn upload nguyên vẹn:

- **Ảnh** (jpg/png/webp/avif/bmp): thumbnail lưới WebP cạnh dài ≤ 800 px, bản xem lightbox
  WebP cạnh dài ≤ 2560 px (chất lượng 0,85). Nén bằng Chromium trong Eagle nên tự xoay
  theo EXIF; không cần FFmpeg. Chỉ dùng bản nén khi nhẹ hơn nguồn ≥ 20 %; ảnh nhỏ
  (< 350 KB, ≤ 2560 px) xem thẳng file gốc. GIF/SVG giữ nguyên.
- **Video**: chỉ giữ file gốc để phát khi là H.264 8-bit 4:2:0 + AAC/MP3 trong MP4 và không
  nặng (≤ 1920 px, ≤ 8 Mbps) — loại phát được trên mọi trình duyệt kể cả Safari iPhone/iPad
  cũ. Còn lại (VP9/AV1/HEVC trong MP4, WebM, MOV, ProRes, Opus…) luôn có bản MP4 H.264 + AAC
  (cạnh dài ≤ 1920, CRF 23, faststart). Luôn bật khi plugin tìm thấy FFmpeg; không có FFmpeg
  thì kết quả publish cảnh báo. Xem "Gốc" mà trình duyệt không phát được thì web tự chuyển
  sang bản cho web.
- Quyết định nén nhớ theo version file (`ev`, `pvv` trong manifest) nên lần sau chỉ nén
  item mới/đổi. Publish từ CLI (`publish-library.mjs`, Node thuần) bỏ qua bước nén ảnh.
- Trên web: lightbox mặc định xem bản nhẹ; nút **Nhẹ/Gốc** trên thanh lightbox (phím **O**)
  chuyển sang chất lượng gốc, trình duyệt nhớ lựa chọn. Nút ⤓ luôn tải file gốc.

## Cache & độ trễ

- **Sửa trong Eagle → web**: plugin View Share chạy nền chụp folder mỗi ~3 s (folder lớn
  thì tự giãn), publish khi thay đổi giữ nguyên qua hai lượt, nên thường lên web sau
  ~3–6 s cộng thời gian upload file mới. Share vừa bật live sync từ plugin View Share
  Folder được nhận sau ≤ 15 s (lần làm mới danh sách share).
- **Manifest đổi** (plugin đồng bộ, ngừng share, đặt mật khẩu): hub realtime trên kho đẩy
  `{ type: "manifest" }` qua WebSocket (không request Worker nào); viewer tải lại với
  `?want=<updatedAt>` để bỏ qua cache cũ (thực đo local ~0,1 s). Viewer chỉ còn hỏi
  `?since=` làm dự phòng: 5 phút khi đang nối realtime, 15 s khi mất kết nối.
- Worker nhúng manifest công khai tối đa 512 Ki ký tự vào HTML để lưới hiện ngay
  khi tải xong trang. Share có mật khẩu hoặc manifest lớn vẫn dùng API riêng.
  Các yêu cầu đồng thời chỉ dùng chung dữ liệu đã tải xong. Nếu một lượt đọc kho
  đang chạy, lượt khác kiểm tra lại bộ nhớ trong tối đa 350 ms rồi tự đọc nếu cần.
  Trong giây cuối của TTL 5 giây,
  Worker làm mới ở nền. Hết TTL thì chờ kho kiểm tra lại quyền và danh sách file.
- **File** được lưu trong `caches.default`, immutable 1 năm (vì key có version). Share có
  mật khẩu cũng cache ở edge: Worker kiểm cookie trước rồi mới đọc cache, key nằm ở host
  nội bộ (`pw-files.internal`) và trình duyệt vẫn nhận `private`. Request có Range mà cache trượt thì được chuyển
  thẳng cho kho. Khi nhận đủ file qua `bytes=0-`, Worker lưu chính luồng đó vào cache.
  Khi chỉ nhận một phần, Worker tải bản đầy đủ ở nền một lần trong cùng isolate (≤ 200 MB). Trước khi
  trả bất kỳ file nào, Worker luôn kiểm manifest: share đã ngừng hoặc item đã bỏ trả 404
  dù edge vẫn còn bản cache. Header `x-vs-cache` (hit/miss/bypass) và `server-timing`
  giúp đo độ trễ.
- server tắt hoặc tunnel đứt → Worker dùng manifest cuối cùng đọc được (giữ 7 ngày ở colo,
  thử lại kho mỗi 10 s) nên ảnh/video **đã có ở edge vẫn xem được**; realtime (status, ghi
  chú, Sync view) tạm ngưng. Share chưa từng được mở ở colo đó, hoặc file chưa cache, trả
  503 "Kho trên server đang không truy cập được".

## Deploy

```powershell
npm install
npm run setup                                    # wrangler deploy + secret ADMIN_TOKEN
node ..\view-share-store\scripts\deploy.mjs      # kho trên server (systemd)
```

## Dev / test

```powershell
# kho local + Worker local (wrangler dev đọc STORE_URL thay cho binding VPC)
echo "ADMIN_TOKEN=local-test-token-0123456789`nSTORE_URL=http://127.0.0.1:8791" > .dev.vars
$env:TOKEN="local-test-token-0123456789"; $env:STORE_ROOT=".temp/store"; $env:MIN_FREE_BYTES="0"; node ..\view-share-store\server.mjs
npm run dev                                       # wrangler dev :8797
$env:VS_BASE="http://127.0.0.1:8797"; $env:VS_TOKEN="local-test-token-0123456789"; npm test
# prod: VS_BASE=https://eagle-view-share…workers.dev VS_STORE=http://<server-tailscale-ip>:8791 VS_TOKEN=<token .env>
```

`wrangler dev` không đọc lại `.dev.vars` khi file đổi, nên sửa xong phải chạy lại. `npm run
dev` chạy qua `scripts/local-tmp.mjs`, vì workerd trên máy này không tạo được thư mục
trong `%TEMP%`. Test dùng chính `../view-share/js/*.js`. Phạm vi kiểm: upload stream
95 MB, Range/416, CSP sandbox, tên file tải về tiếng Việt, upload phần chênh lệch, dọn
file cũ, mật khẩu (băm ở Node, kiểm bằng WebCrypto), xoá share, transcode preview, live
sync. Thiếu `VS_BASE` thì test cần Worker tự skip. Đo trên prod ngày 2026-12-01: cả bộ
test 46 s; folder Fire (17 `.mov`, 1,47 GB gồm file gốc và preview) publish xong 44 s.

## Publish từ CLI (không cần mở Eagle)

```powershell
node scripts/publish-library.mjs --library D:\My.library --list
node scripts/publish-library.mjs --library D:\My.library --folder <id|tên> [--no-originals] [--password …]
```

CLI đọc `metadata.json` của library ngay trên đĩa và upload thẳng vào kho (`--store`, mặc
định `http://<server-tailscale-ip>:8791`). Token lấy từ `EAGLE_VIEW_SHARE_TOKEN`.

## Bố cục kho

```
shares/<id>/manifest.json                 tiêu đề, cây folder, item (passwordHash chỉ admin/Worker thấy)
shares/<id>/i/<itemId>/t<mtime>-<size>/thumb.png
shares/<id>/i/<itemId>/v<modifiedAt>-<size>/file.<ext> | preview.mp4
```

Danh sách route admin/internal nằm ở đầu `../view-share-store/server.mjs`. File người
dùng được phục vụ kèm `Content-Security-Policy: sandbox` và `nosniff` (trừ PDF), nên
SVG/HTML có script không chạy được trên origin này.

Bucket R2 `eagle-view-share` (rỗng) còn từ bản cũ và không còn được dùng.
