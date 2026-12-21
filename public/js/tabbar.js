// The bottom tab bar (Picks / Board / Account, plus Admin for admins).
// Loaded right after the bar's markup on every page, so it runs before the
// first paint. Whether to show the Admin tab is cached on this device, so
// it's there from the start instead of popping in once /api/auth/me
// answers; requireLogin() in api.js corrects it from the account.
(function () {
  var KEY = 'pickem-admin';
  document.body.classList.add('has-tabnav');

  function paint(isAdmin) {
    var a = document.getElementById('tabAdmin');
    if (a && !a.classList.contains('active')) a.hidden = !isAdmin;
  }

  var cached = false;
  try { cached = localStorage.getItem(KEY) === '1'; } catch (e) { /* storage blocked */ }
  paint(cached);

  window.pickemNav = {
    setAdmin: function (isAdmin) {
      try { localStorage.setItem(KEY, isAdmin ? '1' : '0'); } catch (e) { /* storage blocked */ }
      paint(isAdmin);
    },
    // Picks and Board are both views of index.html: it marks which one is on.
    setActive: function (id) {
      var items = document.querySelectorAll('.tabnav-item');
      for (var i = 0; i < items.length; i++) {
        var on = items[i].id === id;
        items[i].classList.toggle('active', on);
        if (on) items[i].setAttribute('aria-current', 'page');
        else items[i].removeAttribute('aria-current');
      }
    },
  };
})();
