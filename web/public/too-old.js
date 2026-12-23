// Plain old JavaScript, because it is for browsers that can't run the page itself.
addEventListener("load", () => {
  var app = document.getElementById("app");
  if (app.firstChild) return;
  var text = document.createElement("p");
  text.setAttribute("role", "alert");
  text.style.cssText = "margin: 2rem 1.5rem; font: 1.125rem/1.5 sans-serif";
  text.textContent =
    "bumblebee could not start. Reload the page. If that doesn\u2019t help, this browser is too old: update it, or open this page in another one.";
  app.appendChild(text);
});
