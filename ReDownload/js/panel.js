module.exports = function panel(document, storage, start, stop) {
  const el = id => document.getElementById(id);
  const key = "redownload.history.v1";
  let entries = [];
  try { entries = JSON.parse(storage.getItem(key) || "[]"); } catch (error) { console.warn(error); }

  function render() {
    el("empty").hidden = entries.length > 0;
    el("clear").hidden = !entries.length;
    el("history").replaceChildren(...entries.map(entry => {
      const row = document.createElement("div");
      row.className = entry.ok ? "entry" : "entry failed";
      row.innerHTML = '<span class="dot"></span><div><strong></strong><small></small></div><time></time>';
      row.querySelector("strong").textContent = entry.name;
      row.querySelector("small").textContent = entry.message;
      row.querySelector("time").textContent = new Date(entry.time).toLocaleString("vi-VN", {
        day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
      });
      return row;
    }));
  }
  function save() {
    render();
    try { storage.setItem(key, JSON.stringify(entries)); }
    catch { el("feedback").textContent = "Không thể lưu lịch sử trên máy."; }
  }
  el("clear").onclick = () => { entries = []; save(); };
  el("start").onclick = () => start();
  el("stop").onclick = stop;
  render();
  return {
    theme(value) {
      document.documentElement.className = /^light/i.test(value) ? "light" : "dark";
    },
    busy(active) {
      el("start").disabled = active;
      el("stop").hidden = !active;
      el("bar").hidden = !active;
      el("bar").removeAttribute("value");
      el("count").textContent = active ? "Đang chuẩn bị…" : "Sẵn sàng";
      el("name").textContent = "";
      if (active) el("status").textContent = el("feedback").textContent = "";
    },
    progress(position, name, status) {
      el("count").textContent = "Mục " + position;
      el("name").textContent = name;
      el("status").textContent = status;
      const match = status.match(/([\d.]+)%/);
      if (match) el("bar").value = Number(match[1]);
      else el("bar").removeAttribute("value");
    },
    summary(text) { el("status").textContent = text; },
    error(text) { el("feedback").textContent = text; },
    record(name, message, ok) {
      entries.unshift({ name, message, ok, time: Date.now() });
      entries.length = Math.min(entries.length, 100);
      save();
    },
  };
};
