/**
 * Production Shopify AI Search & Discovery - Checkout Upsell & Auto-Discount Countdown Popup
 */
(function () {
  'use strict';

  const CONFIG = {
    apiHost: window.ShopifyAISearchHost || 'http://localhost:8080',
    shopDomain: window.ShopifyAISearchShopDomain || (window.Shopify && window.Shopify.shop) || '',
  };

  class ShopifyUpsellPopupWidget {
    constructor() {
      this.config = null;
      this.discountData = null;
      this.countdownInterval = null;
      this.remainingSeconds = 7200;
      this.init();
    }

    async init() {
      document.addEventListener('DOMContentLoaded', () => {
        this.fetchConfigAndAttach();
      });
    }

    async fetchConfigAndAttach() {
      try {
        // 1. Fetch current cart info for triggering validation
        let productIds = '';
        try {
          const cartRes = await fetch('/cart.js');
          if (cartRes.ok) {
            const cart = await cartRes.json();
            productIds = (cart.items || []).map(item => item.product_id).join(',');
          }
        } catch (cartErr) {
          console.warn('Failed to fetch Shopify cart data:', cartErr);
        }

        // 2. Determine page context
        let pageContext = 'cart';
        if (window.location.pathname.includes('/checkout')) {
          pageContext = 'checkout';
        } else if (window.location.pathname.includes('/products/')) {
          pageContext = 'product';
          const productResourceId = window.ShopifyAnalytics?.meta?.page?.resourceId;
          if (productResourceId) {
            productIds = productIds ? `${productIds},${productResourceId}` : productResourceId.toString();
          }
        } else if (window.location.pathname.includes('/collections/')) {
          pageContext = 'collection';
        }

        // 3. Retrieve customer ID if logged in
        const customerId = window.ShopifyAnalytics?.meta?.page?.customerId || '';

        // 4. Call backend targeting configuration endpoint
        const shopParam = CONFIG.shopDomain ? `shop=${encodeURIComponent(CONFIG.shopDomain)}` : 'shop_id=1';
        const targetingParams = `&page=${pageContext}&product_ids=${productIds}&customer_id=${customerId}`;
        const res = await fetch(`${CONFIG.apiHost}/api/v1/upsell/config?${shopParam}${targetingParams}`);
        if (!res.ok) return;

        const data = await res.json();
        if (!data || !data.active || !data.settings) return;

        this.config = data.settings;
        this.remainingSeconds = this.config.countdown_seconds || 7200;
        this.attachToCheckoutTriggers();
      } catch (e) {
        console.error('Failed to load Upsell Config:', e);
      }
    }

    attachToCheckoutTriggers() {
      const checkoutButtons = document.querySelectorAll('button[name="checkout"], a[href="/checkout"], input[name="checkout"], form[action="/cart"] button[type="submit"]');
      checkoutButtons.forEach(btn => {
        btn.addEventListener('click', (e) => {
          if (!sessionStorage.getItem('shopify_upsell_shown')) {
            e.preventDefault();
            e.stopPropagation();
            this.showUpsellPopup();
          }
        });
      });
    }

    async showUpsellPopup() {
      sessionStorage.setItem('shopify_upsell_shown', 'true');

      // Fetch dynamic discount code
      try {
        const shopParam = CONFIG.shopDomain ? `shop=${encodeURIComponent(CONFIG.shopDomain)}` : 'shop_id=1';
        const res = await fetch(`${CONFIG.apiHost}/api/v1/upsell/generate-discount?${shopParam}`, { method: 'POST' });
        if (res.ok) {
          this.discountData = await res.json();
          if (this.discountData && this.discountData.expires_at) {
            const expTime = new Date(this.discountData.expires_at).getTime();
            localStorage.setItem('shopify_upsell_expires_at', expTime.toString());
            localStorage.setItem('shopify_upsell_code', this.discountData.code);
            localStorage.setItem('shopify_upsell_formatted', this.discountData.formatted);
          }
        }
      } catch (e) {}

      // Calculate synchronized remaining seconds
      const savedExp = localStorage.getItem('shopify_upsell_expires_at');
      if (savedExp) {
        const diffSecs = Math.floor((parseInt(savedExp, 10) - Date.now()) / 1000);
        this.remainingSeconds = diffSecs > 0 ? diffSecs : 0;
      }

      this.renderModalDOM();
      this.startCountdown();
    }

    renderModalDOM() {
      if (document.getElementById('shopify-upsell-modal')) return;

      const discountTag = this.discountData ? this.discountData.formatted : (this.config.discount_type === 'percentage' ? `${this.config.discount_value}% OFF` : `$${this.config.discount_value.toFixed(2)} OFF`);
      const promoCode = this.discountData ? this.discountData.code : 'SPECIAL-OFFER';

      const overlay = document.createElement('div');
      overlay.id = 'shopify-upsell-modal';
      overlay.style.cssText = 'position:fixed;inset:0;z-index:999999;background:rgba(15,23,42,0.65);backdrop-filter:blur(8px);display:flex;align-items:center;justify-content:center;padding:16px;animation:fadeIn 0.25s ease-out;';

      overlay.innerHTML = `
        <style>
          @keyframes fadeIn { from { opacity:0; transform:scale(0.95); } to { opacity:1; transform:scale(1); } }
          @keyframes pulseBadge { 0%,100% { transform:scale(1); } 50% { transform:scale(1.05); } }
          .upsell-card { background:#ffffff; width:100%; max-width:440px; border-radius:24px; padding:32px 28px; box-shadow:0 25px 50px -12px rgba(0,0,0,0.25); text-align:center; position:relative; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
          .upsell-close { position:absolute; top:16px; right:16px; background:none; border:none; font-size:24px; color:#94a3b8; cursor:pointer; line-height:1; }
          .upsell-badge { display:inline-block; background:linear-gradient(135deg,#059669,#10b981); color:#ffffff; font-weight:800; font-size:22px; padding:8px 20px; border-radius:9999px; margin-bottom:16px; animation:pulseBadge 2s infinite ease-in-out; box-shadow:0 4px 14px rgba(16,185,129,0.35); }
          .upsell-timer { display:flex; justify-center:center; align-items:center; gap:8px; background:#f8fafc; border:1px solid #e2e8f0; border-radius:16px; padding:12px; margin:20px 0; font-size:28px; font-weight:900; color:#dc2626; font-mono:true; }
          .upsell-btn { display:block; width:100%; background:linear-gradient(135deg,#059669,#047857); color:#ffffff; font-weight:700; font-size:16px; padding:16px; border-radius:14px; border:none; cursor:pointer; transition:all 0.2s; text-decoration:none; margin-top:16px; box-shadow:0 4px 12px rgba(5,150,105,0.3); }
          .upsell-btn:hover { background:#047857; transform:translateY(-1px); }
          .upsell-skip { display:inline-block; margin-top:12px; font-size:13px; color:#64748b; text-decoration:underline; cursor:pointer; }
        </style>
        <div class="upsell-card">
          <button class="upsell-close" id="upsell-close-btn">&times;</button>
          <div class="upsell-badge">🎉 Claim ${discountTag}</div>
          <h2 style="margin:0 0 8px;font-size:22px;font-weight:800;color:#0f172a;">${this.escapeHTML(this.config.headline)}</h2>
          <p style="margin:0;font-size:14px;color:#475569;line-height:1.5;">${this.escapeHTML(this.config.subheadline)}</p>

          <div class="upsell-timer" style="justify-content:center;">
            <span>⏱️ Expires in</span>
            <span id="upsell-countdown-display">05:00</span>
          </div>

          <div style="background:#f1f5f9;border:1px dashed #cbd5e1;border-radius:10px;padding:8px 12px;font-size:13px;color:#334155;margin-bottom:8px;">
            Discount Code: <strong style="color:#059669;font-size:14px;">${promoCode}</strong>
          </div>

          <button class="upsell-btn" id="upsell-claim-btn">
            Apply ${discountTag} & Proceed to Checkout →
          </button>
          <span class="upsell-skip" id="upsell-skip-btn">No thanks, I'll pay full price</span>
        </div>
      `;

      document.body.appendChild(overlay);

      document.getElementById('upsell-close-btn').onclick = () => this.dismissModal();
      document.getElementById('upsell-skip-btn').onclick = () => this.proceedToCheckoutDirect();
      document.getElementById('upsell-claim-btn').onclick = () => this.proceedToCheckoutWithDiscount(promoCode);
    }

    startCountdown() {
      this.updateCountdownDisplay();
      this.countdownInterval = setInterval(() => {
        this.remainingSeconds--;
        if (this.remainingSeconds <= 0) {
          clearInterval(this.countdownInterval);
          this.remainingSeconds = 0;
        }
        this.updateCountdownDisplay();
      }, 1000);
    }

    updateCountdownDisplay() {
      const display = document.getElementById('upsell-countdown-display');
      if (!display) return;

      const hrs = Math.floor(this.remainingSeconds / 3600);
      const mins = Math.floor((this.remainingSeconds % 3600) / 60);
      const secs = this.remainingSeconds % 60;
      if (hrs > 0) {
        display.textContent = `${hrs.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
      } else {
        display.textContent = `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
      }
    }

    proceedToCheckoutWithDiscount(code) {
      window.location.href = `/checkout?discount=${encodeURIComponent(code)}`;
    }

    proceedToCheckoutDirect() {
      window.location.href = '/checkout';
    }

    dismissModal() {
      const modal = document.getElementById('shopify-upsell-modal');
      if (modal) modal.remove();
      if (this.countdownInterval) clearInterval(this.countdownInterval);
    }

    escapeHTML(str) {
      if (!str) return '';
      return str.replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
    }
  }

  new ShopifyUpsellPopupWidget();
})();
