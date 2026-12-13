// Runs before React loads: apply the saved theme so there's no light/dark flash.
// A separate file (not inline) so the Content-Security-Policy can forbid inline scripts.
try {
  var t = JSON.parse(localStorage.getItem("shopwave.theme") || "null");
  if (t === "dark" || (!t && matchMedia("(prefers-color-scheme: dark)").matches))
    document.documentElement.dataset.theme = "dark";
} catch (e) {
  /* storage unavailable: default theme */
}
