/**
 * Production Shopify AI Search & Discovery Replacement Embed Widget
 */
(function () {
  'use strict';

  const CONFIG = {
    apiHost: window.ShopifyAISearchHost || 'http://localhost:8080',
    shopDomain: window.ShopifyAISearchShopDomain || (window.Shopify && window.Shopify.shop) || '',
    shopID: window.ShopifyAISearchShopID || 1,
    debounceMs: 250,
  };

  class ShopifyAISearchWidget {
    constructor() {
      this.searchInput = null;
      this.resultsContainer = null;
      this.debounceTimer = null;
      this.currentQuery = '';
      this.init();
    }

    init() {
      document.addEventListener('DOMContentLoaded', () => {
        this.attachToSearchInputs();
        this.injectSearchOverlay();
      });
    }

    attachToSearchInputs() {
      const inputs = document.querySelectorAll('input[type="search"], input[name="q"]');
      inputs.forEach(input => {
        input.setAttribute('autocomplete', 'off');
        input.addEventListener('input', (e) => this.onInput(e.target.value));
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            this.trackSearchEvent(e.target.value);
          }
        });
      });
    }

    onInput(val) {
      clearTimeout(this.debounceTimer);
      const query = val.trim();
      if (!query) {
        this.hideOverlay();
        return;
      }

      this.debounceTimer = setTimeout(() => {
        this.fetchAutocomplete(query);
      }, CONFIG.debounceMs);
    }

    async fetchAutocomplete(query) {
      try {
        const shopParam = CONFIG.shopDomain ? `shop=${encodeURIComponent(CONFIG.shopDomain)}` : `shop_id=${CONFIG.shopID}`;
        const res = await fetch(`${CONFIG.apiHost}/api/v1/autocomplete?${shopParam}&q=${encodeURIComponent(query)}`);
        if (!res.ok) return;
        const data = await res.json();
        this.renderOverlayResults(query, data);
      } catch (err) {
        console.error('Shopify AI Search Autocomplete Error:', err);
      }
    }

    injectSearchOverlay() {
      if (document.getElementById('shopify-ai-search-overlay')) return;

      const modal = document.createElement('div');
      modal.id = 'shopify-ai-search-overlay';
      modal.style.cssText = `
        display: none;
        position: absolute;
        z-index: 999999;
        background: #ffffff;
        border-radius: 8px;
        box-shadow: 0 10px 25px rgba(0,0,0,0.15);
        max-height: 450px;
        overflow-y: auto;
        width: 380px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        padding: 12px;
      `;
      document.body.appendChild(modal);
      this.resultsContainer = modal;
    }

    renderOverlayResults(query, data) {
      const target = document.activeElement;
      if (!target || !this.resultsContainer) return;

      const rect = target.getBoundingClientRect();
      this.resultsContainer.style.top = `${window.scrollY + rect.bottom + 6}px`;
      this.resultsContainer.style.left = `${window.scrollX + rect.left}px`;
      this.resultsContainer.style.display = 'block';

      let html = '';

      // Suggestions
      if (data.suggestions && data.suggestions.length > 0) {
        html += `<div style="font-size:11px; font-weight:700; color:#8c9196; text-transform:uppercase; margin-bottom:6px;">Suggestions</div>`;
        data.suggestions.forEach(s => {
          html += `<div class="ai-search-sug" style="padding:6px; cursor:pointer; font-size:14px; color:#202223;">🔍 ${s}</div>`;
        });
      }

      // Products
      if (data.products && data.products.length > 0) {
        html += `<div style="font-size:11px; font-weight:700; color:#8c9196; text-transform:uppercase; margin-top:10px; margin-bottom:6px;">Products</div>`;
        data.products.forEach(p => {
          html += `
            <a href="/products/${p.handle}" class="ai-search-prod" data-keyword="${query}" data-prod-id="${p.product_id}" style="display:flex; align-items:center; text-decoration:none; color:inherit; padding:8px 4px; border-bottom:1px solid #f1f2f3;">
              <img src="${p.image || 'https://via.placeholder.com/48'}" style="width:40px; height:40px; object-fit:cover; border-radius:4px; margin-right:10px;" />
              <div>
                <div style="font-weight:600; font-size:13px; color:#008060;">${p.title}</div>
                <div style="font-size:12px; color:#6d7175;">$${p.price_min.toFixed(2)}</div>
              </div>
            </a>
          `;
        });
      }

      this.resultsContainer.innerHTML = html;

      // Attach click listeners for analytics tracking
      this.resultsContainer.querySelectorAll('.ai-search-prod').forEach(el => {
        el.addEventListener('click', (e) => {
          const kw = el.getAttribute('data-keyword');
          this.trackClickEvent(kw);
        });
      });
    }

    hideOverlay() {
      if (this.resultsContainer) {
        this.resultsContainer.style.display = 'none';
      }
    }

    async trackClickEvent(keyword) {
      if (!keyword) return;
      try {
        await fetch(`${CONFIG.apiHost}/api/v1/analytics/event`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            shop_id: CONFIG.shopID,
            shop_domain: CONFIG.shopDomain,
            keyword: keyword,
            event_type: 'click',
          }),
        });
      } catch (e) {}
    }

    async trackSearchEvent(keyword) {
      if (!keyword) return;
      try {
        await fetch(`${CONFIG.apiHost}/api/v1/analytics/event`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            shop_id: CONFIG.shopID,
            shop_domain: CONFIG.shopDomain,
            keyword: keyword,
            event_type: 'search',
          }),
        });
      } catch (e) {}
    }
  }

  new ShopifyAISearchWidget();
})();
