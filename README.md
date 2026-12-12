# eagle-app

Plugin cho [Eagle](https://eagle.cool).

- `ReDownload/` mở bảng tiến độ và 100 lượt tải gần nhất khi bấm icon. Chọn item có URL rồi bấm **Tải lại mục đã chọn** để thay file, cập nhật Title và Notes theo nguồn. Trường nào nguồn để trống sẽ giữ nguyên. Cần FFmpeg và yt-dlp đi kèm Video Downloader 3.0.1 hoặc bản Karasuda 3.0.0.
  - Chuột phải vào item → **Plugins → ReDownload** hoặc bấm icon ReDownload để mở cùng một bảng. Bấm **Tải lại mục đã chọn** để bắt đầu. Có thể ẩn bảng trong khi tải.
- `split video into gifs/`: cắt video theo cảnh thành GIF
- `video scene picker/`: lấy ảnh từng cảnh trong video
- `view-share/`, `view-share-folder/`: share folder Eagle thành trang web
- `view-share-store/`, `view-share-worker/`: server và web cho View Share

Cần FFmpeg.

## Dev

Eagle → Plugins → Developer options → Import local project.

View Share đọc cấu hình từ `.env` ở thư mục cha:

```
EAGLE_VIEW_SHARE_TOKEN=
EAGLE_VIEW_SHARE_URL=
EAGLE_VIEW_SHARE_STORE_URL=
EAGLE_VIEW_SHARE_SSH_HOST=
EAGLE_VIEW_SHARE_VPC_SERVICE_ID=
```

Sửa `view-share/js/` xong thì chạy `node scripts/sync-shared.mjs`.
