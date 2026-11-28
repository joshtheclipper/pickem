// The app doesn't zoom: no pinch-to-zoom and no double-tap zoom, so it feels
// like a native app on a phone. Android Chrome follows the viewport tag
// (user-scalable=no) and newer browsers the CSS (touch-action: pan-x pan-y
// in style.css), but iPhone Safari ignores both for pinching, so cancel its
// pinch gesture here.
['gesturestart', 'gesturechange', 'gestureend'].forEach((type) => {
  document.addEventListener(type, (e) => e.preventDefault(), { passive: false });
});
