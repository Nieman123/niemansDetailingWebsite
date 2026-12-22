// Shared behavior for public pages: analytics helper, mobile menu, footer year.
(function () {
  'use strict';

  // JavaScript errors on public pages show up on the admin Health page.
  if (!window.__ndErrorReport) {
    var errorReport = document.createElement('script');
    errorReport.src = '/scripts/error-report.js';
    errorReport.defer = true;
    document.head.appendChild(errorReport);
  }

  if (typeof window.trackEvent !== 'function') {
    window.trackEvent = function (category, action, label) {
      var clean = function (value) {
        return String(value || '')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_+|_+$/g, '')
          .slice(0, 32);
      };
      var eventName = [clean(category), clean(action)].filter(Boolean).join('_') || 'site_event';
      var params = {};
      if (category) params.event_category = category;
      if (action) params.event_action = action;
      if (label) params.event_label = label;
      if (typeof window.gtag === 'function') {
        window.gtag('event', eventName, params);
      } else if (Array.isArray(window.dataLayer)) {
        window.dataLayer.push(Object.assign({ event: eventName }, params));
      }
    };
  }

  // Phone links count as Google Ads phone conversions.
  window.trackPhoneConversion = function () {
    if (typeof window.gtag === 'function') {
      window.gtag('event', 'conversion', { send_to: 'AW-17602789326/QubCCJ7smf0bEM7_1MlB' });
    }
  };

  var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  function initMenu() {
    var toggle = document.querySelector('.nav-toggle');
    var menu = document.getElementById('mobile-menu');
    if (!toggle || !menu) return;

    var closeTimer = 0;
    // `instant` skips the closing wipe, for when the menu no longer applies at this width.
    var setOpen = function (open, instant) {
      clearTimeout(closeTimer);
      toggle.setAttribute('aria-expanded', String(open));
      toggle.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
      document.body.classList.toggle('menu-open', open);
      menu.inert = !open;
      if (open) {
        menu.hidden = false;
        menu.getBoundingClientRect(); // Lay out the closed state first so opening animates from it.
        menu.classList.add('is-open');
        return;
      }
      menu.classList.remove('is-open');
      if (instant || reduceMotion.matches) menu.hidden = true;
      else closeTimer = setTimeout(function () { menu.hidden = true; }, 280);
    };

    toggle.addEventListener('click', function () {
      setOpen(toggle.getAttribute('aria-expanded') !== 'true');
    });
    menu.addEventListener('click', function (event) {
      if (event.target.closest('a')) setOpen(false);
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && toggle.getAttribute('aria-expanded') === 'true') {
        setOpen(false);
        toggle.focus();
      }
    });
    window.matchMedia('(min-width: 961px)').addEventListener('change', function (query) {
      if (query.matches) setOpen(false, true);
    });
  }

  // Plays each section's entrance once, when it is first scrolled to. Styles live in brand.css and home.css.
  // Only parts not yet scrolled into view are held back, so nothing already on view disappears.
  function initReveals() {
    if (reduceMotion.matches || !('IntersectionObserver' in window)) return;
    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        observer.unobserve(entry.target);
        entry.target.dataset.reveal = 'play';
      });
    }, { rootMargin: '0px 0px -12% 0px' });
    document.querySelectorAll(
      '.price-strip__options, .service-feature, .steps, .reviews-score, .testimonial-list blockquote, ' +
      '.about__photo, .gift-promo__card, .service-intro-photo'
    ).forEach(function (node) {
      if (node.getBoundingClientRect().top < window.innerHeight * 0.88) return;
      node.dataset.reveal = 'wait';
      observer.observe(node);
    });
  }

  function initTracking() {
    document.addEventListener('click', function (event) {
      var link = event.target.closest('a[href]');
      if (!link) return;
      var href = link.getAttribute('href');
      if (href.indexOf('tel:') === 0) {
        window.trackEvent('Contact', 'click', link.dataset.track || 'Phone');
        window.trackPhoneConversion();
      } else if (href.indexOf('sms:') === 0) {
        window.trackEvent('Contact', 'click', link.dataset.track || 'Text');
      } else if (link.dataset.track) {
        window.trackEvent('CTA', 'click', link.dataset.track);
      }
    });
  }

  function initYear() {
    document.querySelectorAll('[data-year]').forEach(function (node) {
      node.textContent = String(new Date().getFullYear());
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { initMenu(); initReveals(); initTracking(); initYear(); });
  } else {
    initMenu(); initReveals(); initTracking(); initYear();
  }
})();
