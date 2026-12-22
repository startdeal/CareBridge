// Runs before the first paint so the chosen theme never flashes. Kept as a file because inline scripts are blocked.
// Light unless someone has picked dark with the toggle.
(function () {
  var t = null;
  try { t = localStorage.getItem('sscc-theme'); } catch (e) { /* storage unavailable */ }
  document.documentElement.dataset.theme = t === 'dark' ? 'dark' : 'light';
})();
