const $ = selector => document.querySelector(selector);
const date = new Intl.DateTimeFormat("vi-VN", { day: "numeric", month: "short", year: "numeric" });
let shares = [];
let toastTimer;

async function copy(link) {
  try {
    await navigator.clipboard.writeText(link);
    const toast = $("output");
    toast.textContent = "Đã sao chép link";
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 1800);
  } catch {
    prompt("Sao chép link", link);
  }
}

function card(share) {
  const node = $("#card").content.firstElementChild.cloneNode(true);
  const link = node.querySelector("a");
  const cover = node.querySelector(".cover");
  const title = share.title || "Chưa đặt tên";
  link.href = "/s/" + share.id;
  node.querySelector("h2").textContent = title;
  link.title = title;
  node.querySelector("p").textContent = share.locked ? "Cần mật khẩu" :
    share.itemCount + " mục · " + date.format(share.updatedAt);
  const layout = () => {
    cover.dataset.size = cover.childElementCount;
    if (!cover.childElementCount) cover.textContent = share.locked ? "🔒" : "Chưa có ảnh xem trước";
  };
  for (const thumb of share.thumbs || []) {
    const image = new Image();
    image.alt = "";
    image.loading = "lazy";
    image.onerror = () => { image.remove(); layout(); };
    image.src = "/f/" + share.id + "/" + thumb;
    cover.append(image);
  }
  layout();
  const button = node.querySelector("button");
  button.setAttribute("aria-label", "Sao chép link " + title);
  button.onclick = () => copy(link.href);
  return node;
}

function render() {
  const term = $("#search").value.trim().toLowerCase();
  const filtered = shares.filter(s => (s.title || "").toLowerCase().includes(term));
  $("#count").textContent = filtered.length;
  $("#grid").replaceChildren(...filtered.map(card));
  $("#message").textContent = filtered.length ? "" : shares.length ?
    "Không tìm thấy thư mục phù hợp." : "Chưa có thư mục nào đang chia sẻ.";
}

async function load() {
  if ($("#refresh").disabled) return;
  $("#refresh").disabled = true;
  try {
    const response = await fetch("/api/catalog", { cache: "no-store" });
    if (!response.ok) throw new Error(response.status);
    shares = (await response.json()).shares;
    render();
  } catch {
    $("#message").textContent = "Không tải được danh sách. Bấm làm mới để thử lại.";
  } finally {
    $("#refresh").disabled = false;
  }
}

$("#search").oninput = render;
$("#refresh").onclick = load;
window.addEventListener("pageshow", event => { if (event.persisted) load(); });
load();
