// Keeps the "What happens now" box of a product's page current, without a reload by hand. It only reads the page again.
(function () {
  if (!document.getElementById('next-box')) return;
  async function look() {
    var box = document.getElementById('next-box');
    // Not while the box is in use: the focus would be lost.
    if (document.hidden || box.contains(document.activeElement)) return;
    try {
      var res = await fetch(location.pathname, { credentials: 'same-origin' });
      if (!res.ok) return;
      var now = new DOMParser().parseFromString(await res.text(), 'text/html').getElementById('next-box');
      if (now && now.innerHTML !== box.innerHTML) box.innerHTML = now.innerHTML;
    } catch (e) { /* the next look tries again */ }
  }
  setInterval(look, 20000);
  document.addEventListener('visibilitychange', look);
})();
