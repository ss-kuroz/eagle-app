# eagle-app

Plugin cho [Eagle](https://eagle.cool).

- [Video Downloader Kuro](https://github.com/ss-kuroz/video-downloader-kuro/releases) từ bản 3.1.4 tự tải lại video có URL đang chọn khi mở plugin từ menu chuột phải hoặc thanh công cụ. Kuro hỏi trước khi ghi đè Title, Notes đã chỉnh sửa. Nếu không chọn video có URL, Kuro mở bảng tải mới.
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
