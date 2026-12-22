// Meta (Facebook) pixel: page views, so Facebook ads can measure visits, quote requests and purchases.
// Like Google, it only reports from the production domain. Quote requests (Lead) are sent from quote.js
// and gift card purchases from gift-cards.mjs. Don't add it to pages whose address holds a private link.
(function () {
  'use strict';
  if (location.origin !== 'https://niemansdetailing.com' || window.fbq) return;
  var fbq = window.fbq = function () {
    if (fbq.callMethod) fbq.callMethod.apply(fbq, arguments);
    else fbq.queue.push(arguments);
  };
  if (!window._fbq) window._fbq = fbq;
  fbq.push = fbq;
  fbq.loaded = true;
  fbq.version = '2.0';
  fbq.queue = [];
  var pixel = document.createElement('script');
  pixel.async = true;
  pixel.src = 'https://connect.facebook.net/en_US/fbevents.js';
  document.head.appendChild(pixel);
  fbq('init', '29522799194038474');
  fbq('track', 'PageView');
})();
