// Exchanges #key=... from the bookmarked URL for an HttpOnly cookie.
(function () {
  "use strict";
  var msg = document.getElementById("msg");
  var form = document.getElementById("form");
  var input = document.getElementById("key");

  function login(key) {
    msg.textContent = "Unlocking…";
    return fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-PTT": "1" },
      credentials: "same-origin",
      body: JSON.stringify({ key: key }),
    })
      .then(function (res) {
        if (res.ok) {
          location.replace("/");
          return;
        }
        return res.json().then(
          function (j) { msg.textContent = j.error || "Wrong key"; },
          function () { msg.textContent = "Wrong key"; }
        );
      })
      .catch(function () {
        msg.textContent = "Cannot reach the server.";
      });
  }

  function fromHash() {
    var m = /[#&]key=([^&]+)/.exec(location.hash);
    if (!m) return;
    var key = decodeURIComponent(m[1]);
    history.replaceState(null, "", location.pathname);
    login(key);
  }
  fromHash();
  // Opening the bookmark while this page is already open only changes the hash, with no reload.
  window.addEventListener("hashchange", fromHash);

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    if (input.value.trim()) login(input.value.trim());
  });
})();
