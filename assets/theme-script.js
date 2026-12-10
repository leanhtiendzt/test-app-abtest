(function () {
      const AB_STUDIO_API_DOMAIN = 'https://jtzk68lua5.execute-api.us-east-1.amazonaws.com';

      // ── Config ────────────────────────────────────────────────────────────────
      var PUBLISH_RETRY_INTERVAL_MS  = 50;
      var PUBLISH_RETRY_MAX_ATTEMPTS = 8;            // tổng tối đa 400ms
      var FETCH_TIMEOUT_MS = 600;
      var CONTENT_CACHE_TTL_MS       = 5 * 60 * 1000; // 5 phút
      var PRICE_CACHE_TTL_MS            = 5  * 60 * 1000; // 5 phút — product page: refresh nhanh khi experiment ended
      var PRICE_OTHER_PAGE_CACHE_TTL_MS = 30 * 60 * 1000; // 30 phút — homepage/collection/search, delay tối đa 30 phút khi experiment ended vì visitor không mua từ các page này
                                                          // Cart Transform luôn verify server-side → checkout đúng giá
      var FIRST_PAGE_PRODUCT_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 ngày — first page là product page
      var FIRST_PAGE_OTHER_TTL_MS   = 24 * 60 * 60 * 1000;      // 24h — first page không phải product page

      // ── Page experiment types ─────────────────────────────────────────────────
      // Mỗi page category chỉ chạy 1 loại experiment tại 1 thời điểm.
      // Product page fetch parallel content + price nhưng content ưu tiên hơn price:
      // → Content có data → bỏ price (dù price có data)
      // → Content null → xử lý price
      var PAGE_EXPERIMENT_TYPES = {
        'homepage':    ['content'],
        'product':     ['content', 'price'],
        'collection':  ['content'],
        'custom_page': ['content'],
      };

      // ── Page context — inject từ Shopify Liquid ───────────────────────────────
      var country          = window.ShopifyVars.context.country || null;
      var currency         = window.ShopifyVars.context.currency || null; // ISO code, vd: 'USD', 'EUR'
      var template_suffix  = window.ShopifyVars.context.template_suffix || null;
      var product_id       = window.ShopifyVars.context.product_id || null; // chỉ có trên product page
      var currentView      = new URLSearchParams(window.location.search).get('view');
      var ref              = document.referrer && new URL(document.referrer).hostname;
      var referring_domain = (ref && ref !== window.location.hostname) ? ref : null;

      // ── Split URL redirect params — đọc thẳng từ URL, đơn giản, dễ debug ──────
      var urlParams       = new URLSearchParams(window.location.search);
      var urlControlPath  = urlParams.get('ab_control');
      var urlExperimentId = urlParams.get('ab_exp');
      var urlVariantId    = urlParams.get('ab_variant');
      var hasAbControl    = !!urlControlPath;

      // ── Visitor/session identity ──────────────────────────────────────────────

      // visitor_id: lưu trong cookie TTL 1 năm
      // → tự động gửi lên server mỗi request
      // → Cart Transform đọc được từ hidden input (JS fill khi submit)
      function getVisitorId() {
        var name   = 'visitor_id=';
        var cookie = document.cookie.split('; ').find(function(c) { return c.startsWith(name); });
        if (cookie) return cookie.substring(name.length);
        var id = crypto.randomUUID();
        document.cookie = 'visitor_id=' + id + '; Max-Age=31536000; Path=/; SameSite=Lax';
        return id;
      }

      function getOrCreateId(storage, key) {
        try {
          var id = storage.getItem(key);
          if (!id) {
            id = crypto.randomUUID();
            storage.setItem(key, id);
          }
          return id;
        } catch (e) {
          console.warn('[ABStudio] Storage lỗi/bị chặn cho key ' + key + ':', e);
          return null;
        }
      }

      var visitor_id = getVisitorId();
      var session_id = getOrCreateId(sessionStorage, 'ab_session_id');

      // ── Helpers ───────────────────────────────────────────────────────────────
      function getDeviceType() {
        var ua = navigator.userAgent.toLowerCase();
        if (/tablet|ipad|playbook|silk/.test(ua)) return 'tablet';
        if (/mobile|iphone|ipod|android|blackberry|mini|windows\sce|palm/.test(ua)) return 'mobile';
        return 'desktop';
      }

      function getPageUrl() {
        var path = window.location.pathname.replace(/\/+$/, '');
        return path === '' ? '/' : path;
      }

      function getPageUrlFromUrl(url) {
        var path = url.pathname.replace(/\/+$/, '');
        return path === '' ? '/' : path;
      }

      function getContentExperimentCacheKey(targetPageUrl, targetCountry) {
        var resolvedPageUrl = targetPageUrl || pageUrl;
        var resolvedCountry = targetCountry || country || 'unknown';
        return resolvedCountry + '::' + resolvedPageUrl;
      }

      function getUTMParam(key) {
        var p     = new URLSearchParams(window.location.search);
        var value = p.get(key);
        if (value) {
          localStorage.setItem(key, value);
          return value;
        }
        return localStorage.getItem(key) || null;
      }

      function getPageCategory(pageUrl) {
        if (pageUrl === '/')                    return 'homepage';
        if (pageUrl.startsWith('/products'))    return 'product';
        if (pageUrl.startsWith('/collections')) return 'collection';
        if (pageUrl.startsWith('/pages'))       return 'custom_page';
        return null;
      }

      // Tính 1 lần, dùng lại cho cả fetchExperiment + getPageCategory
      var pageUrl    = getPageUrl();
      var deviceType = getDeviceType();
      var utmParams  = {
        utm_source:   getUTMParam('utm_source'),
        utm_medium:   getUTMParam('utm_medium'),
        utm_campaign: getUTMParam('utm_campaign'),
        utm_content:  getUTMParam('utm_content'),
        utm_term:     getUTMParam('utm_term'),
      };

      // ── First page tracking ───────────────────────────────────────────────────
      // Lưu trang đầu tiên visitor vào store. Price experiment chỉ apply khi
      // first page = product page đang được test.
      // TTL: product page 90 ngày, các page khác 24h.
      // Hết hạn → reset → visitor có cơ hội test lại.
      var firstPage = (function() {
        var data = JSON.parse(localStorage.getItem('ab_first_page') || 'null');
        var ttl  = data && data.url.startsWith('/products')
          ? FIRST_PAGE_PRODUCT_TTL_MS
          : FIRST_PAGE_OTHER_TTL_MS;

        if (!data || Date.now() - data.t > ttl) {
          data = { url: pageUrl, t: Date.now() };
          localStorage.setItem('ab_first_page', JSON.stringify(data));
        }

        return data.url;
      })();

      // ── Canonical tag (Split URL) — chạy độc lập, không phụ thuộc fetch ────────
      (function injectCanonicalTagIfNeeded() {
        if (!urlControlPath) return;
        var existing = document.querySelector('link[rel="canonical"]');
        if (existing) existing.remove();
        var link  = document.createElement('link');
        link.rel  = 'canonical';
        link.href = window.location.origin + urlControlPath;
        document.head.appendChild(link);
      })();

      // ── Build experiment data ─────────────────────────────────────────────────
      // experiment = null khi không có test nào chạy — experiment_id/variant_id
      // trả về null, các field visitor/session/UTM vẫn đầy đủ như bình thường.
      function buildExperimentData(experiment, extraData) {
        return Object.assign({
          experiment_id:    experiment ? experiment.experiment_id : null,
          variant_id:       experiment ? experiment.variant_id    : null,
          visitor_id:       visitor_id,
          session_id:       session_id,
          country:          country,
          referring_domain: referring_domain,
          fbclid:           getUTMParam('fbclid'),
          gclid:            getUTMParam('gclid'),
          ttclid:           getUTMParam('ttclid'),
          cjevent:          getUTMParam('cjevent'),
          epik:             getUTMParam('epik'),
          utm_source:       utmParams.utm_source,
          utm_medium:       utmParams.utm_medium,
          utm_campaign:     utmParams.utm_campaign,
          utm_content:      utmParams.utm_content,
          utm_term:         utmParams.utm_term,
        }, extraData || {});
      }

      // ══════════════════════════════════════════════════════════════════════════
      // Resolve action theo loại experiment trong 'content' — ĐÂY LÀ NƠI DUY NHẤT
      // cần sửa/thêm khi Duplicate Template hay Split URL đổi cách trả dữ liệu.
      // ══════════════════════════════════════════════════════════════════════════

      function resolveTemplateAction(suffix, baseUrl, refCurrentView) {
        if (suffix === '' || refCurrentView === suffix) return { type: 'stay' };
        if (!suffix) return null;
        var url = new URL(baseUrl);
        url.searchParams.set('view', suffix);
        return { type: 'redirect', url: url.toString() };
      }

      function resolveSplitUrlAction(variantPath, passUrlParams, refPageUrl, sourceQueryString, experimentId, variantId) {
        if (!variantPath || variantPath === refPageUrl) return { type: 'stay' };
        var target = new URL(window.location.origin + variantPath);
        if (passUrlParams) {
          new URLSearchParams(sourceQueryString).forEach(function(value, key) {
            target.searchParams.set(key, value);
          });
        }
        target.searchParams.set('ab_control', refPageUrl);
        if (experimentId) target.searchParams.set('ab_exp', experimentId);
        if (variantId)    target.searchParams.set('ab_variant', variantId);
        return { type: 'redirect', url: target.toString() };
      }

      function resolveActionForVariant(variantData, opts) {
        if (!variantData) return null;
        if (typeof variantData.path === 'string') {
          return resolveSplitUrlAction(variantData.path, variantData.pass_url_params, opts.refPageUrl, opts.sourceQueryString, opts.experimentId, opts.variantId);
        }
        if (typeof variantData.template_suffix === 'string') {
          return resolveTemplateAction(variantData.template_suffix, opts.baseUrlForRedirect, opts.refCurrentView);
        }
        return null;
      }

      function applyContentExperiment(action, data) {
        if (action.type === 'redirect') {
          window.location.replace(action.url);
          return;
        }
        publishExperiment(data);
      }

      // ── Content experiment cache (localStorage + TTL 5 phút) ─────────────────
      // localStorage để persist qua các tab, tránh call API lại khi mở tab mới
      function getCachedContentExperiment(targetPageUrl) {
        try {
          var cacheKey = getContentExperimentCacheKey(targetPageUrl);
          var cache    = JSON.parse(localStorage.getItem('ab_content_experiment_cache') || '{}');
          var cached   = cache[cacheKey] || null;
          if (!cached) return null;

          // Cache hết TTL → xóa + return null → sẽ call API lại
          if (Date.now() - cached.cached_at > CONTENT_CACHE_TTL_MS) {
            delete cache[cacheKey];
            localStorage.setItem('ab_content_experiment_cache', JSON.stringify(cache));
            return null;
          }
          return cached;
        } catch(e) {
          console.warn('[ABStudio] Failed to read content experiment cache:', e);
          return null;
        }
      }

      function setCachedContentExperiment(data, targetPageUrl) {
        try {
          var cacheKey = getContentExperimentCacheKey(targetPageUrl, data && data.country);
          var cache    = JSON.parse(localStorage.getItem('ab_content_experiment_cache') || '{}');
          cache[cacheKey] = Object.assign({}, data, { cached_at: Date.now() });
          localStorage.setItem('ab_content_experiment_cache', JSON.stringify(cache));
        } catch(e) {
          console.warn('[ABStudio] Failed to write content experiment cache:', e);
        }
      }

      // ── Price experiment cache (localStorage + TTL 5 phút) ───────────────────
      // localStorage để persist qua các tab
      // Cache per product_id → lưu tất cả variant configs của product
      function getPriceExperimentCache(productId) {
        try {
          if (!productId) return null;
          var cache  = JSON.parse(localStorage.getItem('ab_price_experiment_cache') || '{}');
          var cached = cache[productId] || null;
          if (!cached) return null;

          // Cache hết TTL → xóa + return null → sẽ call API lại
          if (Date.now() - cached.cached_at > PRICE_CACHE_TTL_MS) {
            delete cache[productId];
            localStorage.setItem('ab_price_experiment_cache', JSON.stringify(cache));
            return null;
          }
          return cached;
        } catch(e) {
          console.warn('[ABStudio] Failed to read price experiment cache:', e);
          return null;
        }
      }

      function setPriceExperimentCache(productId, data) {
        try {
          if (!productId) return;
          var cache        = JSON.parse(localStorage.getItem('ab_price_experiment_cache') || '{}');
          cache[productId] = Object.assign({}, data, { cached_at: Date.now() });
          localStorage.setItem('ab_price_experiment_cache', JSON.stringify(cache));
        } catch(e) {
          console.warn('[ABStudio] Failed to write price experiment cache:', e);
        }
      }

      // Build cache object từ data + action đã resolve — dùng chung mọi nơi
      function buildCacheData(data, action, targetPageUrl) {
        return Object.assign({}, data,
          action.type === 'redirect' ? { action: 'redirect', url: action.url } : { action: 'stay' },
          { page_url: targetPageUrl }
        );
      }

      // Nếu cached redirect trỏ tới cùng path (chỉ khác ?view=) → trả về suffix đó.
      // Nếu trỏ sang path khác hẳn (vd Split URL) → trả null, không áp dụng được
      // cho việc rewrite href của link (chỉ hữu ích cho hover-prefetch).
      function getSamePathViewParam(redirectUrl, targetPageUrl) {
        try {
          var u     = new URL(redirectUrl, window.location.origin);
          var uPath = u.pathname.replace(/\/+$/, '') || '/';
          if (uPath !== targetPageUrl) return null;
          return u.searchParams.get('view');
        } catch(e) {
          return null;
        }
      }

      // ── Fetch experiment theo type ────────────────────────────────────────────
      function fetchExperiment(type, targetPageUrl) {
        var input = {
          page_url:         targetPageUrl || pageUrl,
          visitor_id:       visitor_id,
          device_type:      deviceType,
          experiment_type:  type,
          template_suffix:  template_suffix,
          utm_source:       utmParams.utm_source,
          utm_medium:       utmParams.utm_medium,
          utm_campaign:     utmParams.utm_campaign,
          utm_content:      utmParams.utm_content,
          country:          country,
          referring_domain: referring_domain,
        };

        // Price experiment cần thêm product_id để query đúng experiment
        if (type === 'price' && product_id) {
          input.experiment_data = { product_id: product_id };
        }

        return fetch(AB_STUDIO_API_DOMAIN + '/active-experiment', {
          method: 'POST',
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query: [
              'query GetActiveExperiment($input: GetActiveExperimentInput!) {',
              '  getActiveExperiment(input: $input) {',
              '    experiment_id',
              '    variant_id',
              '    experiment_type',
              '    variant_data',
              '  }',
              '}'
            ].join('\n'),
            variables: { input: input }
          })
        })
        .then(function(res) {
          if (!res.ok) throw new Error('API error: ' + res.status);
          return res.json();
        })
        .catch(function(err) {
          console.warn('[ABStudio] fetchExperiment(' + type + ') failed:', err);
          if (err.name === 'AbortError') {
            console.log('[ABStudio] API aborted by prehide timeout');
          }
          return null;
        });
      }

      // ── Publish sự kiện cho Pixel ─────────────────────────────────────────────
      var hasPublishedTrackingEvent = false;

      function publish(eventName, data) {
        function tryPublish() {
          if (!(window.Shopify && window.Shopify.analytics)) return false;
          try {
            Shopify.analytics.publish(eventName, data);
            return true;
          } catch (err) {
            console.warn('[ABStudio] Failed to publish ' + eventName + ' event:', err);
            return false;
          }
        }

        if (tryPublish()) return Promise.resolve(true);

        return new Promise(function(resolve) {
          var attempts      = 0;
          var retryInterval = setInterval(function () {
            attempts++;
            if (tryPublish()) {
              clearInterval(retryInterval);
              resolve(true);
            } else if (attempts >= PUBLISH_RETRY_MAX_ATTEMPTS) {
              console.warn('[ABStudio] Shopify.analytics not available after retries, giving up.');
              clearInterval(retryInterval);
              resolve(false);
            }
          }, PUBLISH_RETRY_INTERVAL_MS);
        });
      }

      function publishExperiment(data) {
        hasPublishedTrackingEvent = true;
        return publish('abstudio:experiment_assigned', data);
      }

      function publishNoActiveExperiment() {
        if (hasPublishedTrackingEvent) return;
        try {
          publishExperiment(buildExperimentData(null));
        } catch (e) {
          console.warn('[ABStudio] publishNoActiveExperiment failed:', e);
        }
      }

      // ══════════════════════════════════════════════════════════════════════════
      // PRICE EXPERIMENT
      // ══════════════════════════════════════════════════════════════════════════

      // ── Tính giá test từ config + giá gốc ────────────────────────────────────
      function calcNewPrice(originalPrice, config) {
        // Convert sang integer cents để tránh floating point errors
        // Đồng bộ logic tính giá với Cart Transform → kết quả luôn khớp
        var originalCents = Math.round(originalPrice * 100);
        var newCents = null;
        if (config.price_type === 'percentage')   newCents = Math.round(originalCents * (1 - config.price_value / 100));
        if (config.price_type === 'fixed_amount') newCents = Math.round(originalCents - config.price_value * 100);
        if (config.price_type === 'fixed_price')  newCents = Math.round(config.price_value * 100);
        // Convert cents → dollars: 65696 cents → $656.96
        return newCents !== null ? newCents / 100 : null;
      }

      // Parse giá từ DOM text (vd: "$100.00" → 100)
      function parsePriceFromText(text) {
        var num = parseFloat((text || '').replace(/[^0-9.]/g, ''));
        return isNaN(num) ? null : num;
      }

      // Format giá sang string USD (vd: 90.5 → "$90.50 USD")
      function formatPrice(amount) {
        return '$' + amount.toFixed(2) + ' USD';
      }

      // ── Override DOM giá cho 1 variant cụ thể ────────────────────────────────
      // Tìm config theo variantId → override price + compare_at_price trên DOM
      // Variant A (control) hoặc không có config → không override → giá gốc Shopify
      function applyPriceConfigToDOM(productId, variantId, priceVariants) {
        if (!productId || !variantId || !priceVariants) {
          console.log('[ABStudio] Price DOM skip: missing params', { productId, variantId, priceVariants: !!priceVariants });
          return;
        }

        // Tìm config cho variant này trong price_variants
        var config = null;
        for (var i = 0; i < priceVariants.length; i++) {
          var pv = priceVariants[i];
          if (String(pv.product_variant_id) === String(variantId)) {
            config = pv;
            break;
          }
        }

        // Không có config → variant A (control) → không override → giá gốc Shopify ✅
        if (!config) {
          console.log('[ABStudio] Price DOM skip: no config for variant', { productId, variantId });
          return;
        }

        // Tìm tất cả elements giá của variant này
        // Có thể có 2 elements: price__regular + price__sale (CSS tự toggle)
        var salePriceEls = document.querySelectorAll(
          '[data-ab-price-sale="' + productId + '"][data-ab-product-variant-id="' + variantId + '"]'
        );
        if (!salePriceEls.length) {
          console.log('[ABStudio] Price DOM skip: no elements found', { productId, variantId });
          return;
        }

        // Đọc giá gốc từ element đang visible (offsetParent !== null)
        // price__regular visible khi không có sale, price__sale visible khi có sale
        var originalPrice = null;
        salePriceEls.forEach(function(el) {
          if (originalPrice === null && el.offsetParent !== null) {
            originalPrice = parsePriceFromText(el.textContent);
          }
        });
        if (originalPrice === null) {
          console.log('[ABStudio] Price DOM skip: cannot parse originalPrice');
          return;
        }

        // Tính giá test
        var newPrice = calcNewPrice(originalPrice, config);
        if (newPrice === null || newPrice === originalPrice) {
          console.log('[ABStudio] Price DOM skip: newPrice invalid', { newPrice, originalPrice });
          return;
        }

        // Override tất cả price sale elements
        // CSS tự toggle đúng element visible (price__regular hoặc price__sale)
        salePriceEls.forEach(function(el) {
          el.textContent = formatPrice(newPrice);
        });

        // Override compare_at_price nếu Shopify có sẵn
        // Giữ nguyên chênh lệch: new_compare = new_price + (original_compare - original_price)
        // Shopify không có compare_at_price → compareEl không visible → skip ✅
        var compareEl = document.querySelector(
          '[data-ab-price-compare="' + productId + '"][data-ab-product-variant-id="' + variantId + '"]'
        );
        if (compareEl && compareEl.offsetParent !== null) {
          var comparePrice = parsePriceFromText(compareEl.textContent);
          if (comparePrice && comparePrice > originalPrice) {
            var diff = comparePrice - originalPrice;
            compareEl.textContent = formatPrice(newPrice + diff);
          }
        }

        return newPrice;
      }

      // ── Apply price cache cho homepage/collection/search ──────────────────────
      // Chỉ apply đúng product của first page, các product khác giữ giá gốc
      // Không call API, không init observer, không fill hidden inputs
      function applyPriceCacheToPage() {
        console.log('[ABStudio] applyPriceCacheToPage called, firstPage=', firstPage, pageCategory);
        if (country !== 'US' || currency !== 'USD') {
          console.log('[ABStudio] applyPriceCacheToPage skip: country=' + country + ' currency=' + currency);
          return;
        }
        if (pageUrl.startsWith('/products')) {
          console.log('[ABStudio] applyPriceCacheToPage skip: product page');
          return;
        }
        // Chỉ apply nếu first page là product page
        if (!firstPage || !firstPage.startsWith('/products')) {
          console.log('[ABStudio] applyPriceCacheToPage skip: firstPage not product', firstPage);
          return;
        }

        // Lấy price cache — chỉ có tối đa 1 product được test (first page product)
        var cache = JSON.parse(localStorage.getItem('ab_price_experiment_cache') || '{}');
        var keys  = Object.keys(cache);
        if (!keys.length) return;

        var productId  = keys[0];
        var cachedData = cache[productId];
        if (!cachedData) return;

        // Check TTL
        if (Date.now() - cachedData.cached_at > PRICE_OTHER_PAGE_CACHE_TTL_MS) {
          console.log('[ABStudio] applyPriceCacheToPage cache expired');
          return;
        }

        var priceVariants = cachedData.variant_data && cachedData.variant_data.price_variants;
        if (!priceVariants) {
          console.log('[ABStudio] applyPriceCacheToPage skip: no priceVariants');
          return;
        }
        applyOtherPagePriceWhenReady(productId, priceVariants);
      }

      function applyProductPagePriceWhenReady(experiment, priceVariants) {
        function apply() {
          var variantInput = document.querySelector('input.product-variant-id');
          if (!variantInput) {
            console.log('[ABStudio] Price skip: no variantInput after DOM ready');
            return;
          }
          var variantId = variantInput.value;
          if (!variantId) {
            console.log('[ABStudio] Price skip: no variantId after DOM ready');
            return;
          }
          var newPrice = applyPriceConfigToDOM(product_id, variantId, priceVariants);
          if (newPrice) {
            console.log('[ABStudio] applyProductPage applied:', product_id, variantId, '->', newPrice, 'country =', country, 'currency =', currency);
          } else {
            console.log('[ABStudio] applyProductPage: no price change for', product_id, variantId, 'country =', country, 'currency =', currency);
          }
          publishExperiment(buildExperimentData(experiment, { new_price: newPrice || null }));
          onProductVariantChange();
          fillCartHiddenInputsOnSubmit();
        }

        if (document.readyState === 'loading') {
          document.addEventListener('DOMContentLoaded', apply);
        } else {
          apply();
        }
      }

      function applyOtherPagePriceWhenReady(productId, priceVariants) {
        function apply() {
          var els = document.querySelectorAll('[data-ab-price-sale="' + productId + '"]');

          // Lấy unique variantIds → apply 1 lần per variant
          var variantIds = {};
          els.forEach(function(el) {
            var variantId = el.getAttribute('data-ab-product-variant-id');
            if (variantId) variantIds[variantId] = true;
          });

          Object.keys(variantIds).forEach(function(variantId) {
            applyPriceConfigToDOM(productId, variantId, priceVariants);
          });
        }

        if (document.readyState === 'loading') {
          document.addEventListener('DOMContentLoaded', apply);
        } else {
          apply();
        }
      }

      // ── Price experiment handler (product page) ───────────────────────────────
      // Apply giá test cho product page:
      // fromCache=true: đọc từ localStorage cache, không lưu lại (tránh lưu 2 lần)
      // fromCache=false: từ API response, lưu cache
      function handlePriceExperiment(experiment, fromCache) {
        if (!experiment || !product_id) {
          console.log('[ABStudio] Price skip: no experiment or product_id', { experiment, product_id });
          return;
        }

        // Chỉ apply cho first page = product page đang được test
        // Visitor vào homepage trước → first page = '/' → skip ✅
        // Visitor vào product khác trước → first page ≠ pageUrl → skip ✅
        if (firstPage !== pageUrl) {
          console.log('[ABStudio] Price experiment skipped: not first page');
          return;
        }

        // Chỉ apply cho US store + currency USD
        if (country !== 'US' || currency !== 'USD') {
          console.log('[ABStudio] Price experiment skipped: country=' + country + ' currency=' + currency);
          return;
        }

        var priceVariants = experiment.variant_data && experiment.variant_data.price_variants;
        if (!priceVariants) {
          console.log('[ABStudio] Price skip: no priceVariants', experiment.variant_data);
          return;
        }

        // Lưu cache nếu từ API (fromCache=false)
        // fromCache=true → đã có cache rồi, không lưu lại tránh reset cached_at
        if (!fromCache) {
          setPriceExperimentCache(product_id, experiment);
        }

        applyProductPagePriceWhenReady(experiment, priceVariants);
      }

      // Đổi variant (size, màu sắc...) trên product page.
      // Dùng MutationObserver theo dõi attribute 'value' thay đổi.
      // Dawn fetch section HTML mới từ server → replace DOM → cần retry đợi DOM settle.
      function onProductVariantChange() {
        if (!product_id) {
          console.log('[ABStudio] onProductVariantChange skip: no product_id');
          return;
        }

        var variantInput = document.querySelector('input.product-variant-id');
        if (!variantInput) {
          console.log('[ABStudio] onProductVariantChange skip: input not found');
          return;
        }

        var RETRY_INTERVAL = 150;
        var MAX_RETRIES    = 5;
        var lastVariantId  = variantInput.value;

        new MutationObserver(function() {
          if (variantInput.value === lastVariantId) return;
          lastVariantId = variantInput.value;
          console.log('[ABStudio] variant changed:', lastVariantId);

          // Dawn fetch HTML mới từ server rồi replace DOM giá
          // → Đợi 200ms cho DOM bắt đầu render, sau đó retry nếu chưa có elements
          var retries = 0;
          function tryApply() {
            var cache = getPriceExperimentCache(product_id);
            if (!cache || !cache.variant_data || !cache.variant_data.price_variants) {
              console.log('[ABStudio] variant change skip: no cache');
              return;
            }

            var newPrice = applyPriceConfigToDOM(product_id, lastVariantId, cache.variant_data.price_variants);
            if (newPrice) {
              console.log('[ABStudio] variant change applied:', newPrice, 'retry:', retries);
              return;
            }

            if (++retries < MAX_RETRIES) {
              setTimeout(tryApply, RETRY_INTERVAL);
            } else {
              console.log('[ABStudio] variant change: gave up after', MAX_RETRIES, 'retries');
            }
          }

          setTimeout(tryApply, 300);
        }).observe(variantInput, { attributes: true, attributeFilter: ['value'] });
      }

      // ── Fill hidden inputs khi visitor submit Add to Cart ─────────────────────
      function fillCartHiddenInputsOnSubmit() {
        document.addEventListener('submit', function(e) {
          var form = e.target;
          if (!form || form.getAttribute('data-type') !== 'add-to-cart-form') return;
          if (!product_id) return;

          var vidEl = form.querySelector('input[name="properties[_ab_variant_id]"]');
          if (!vidEl) return;

          var cache = getPriceExperimentCache(product_id);
          if (cache && cache.variant_id) vidEl.value = cache.variant_id;
        }, true);
      }

      // ══════════════════════════════════════════════════════════════════════════
      // CONTENT EXPERIMENT
      // ══════════════════════════════════════════════════════════════════════════

      function handleContentExperiment(experiment, isVersionBResolved) {
        if (isVersionBResolved) {
          // Case ?view= (Duplicate Template): landing page CÙNG path với trang
          // gốc → đọc được cache (cùng cache key), publish lại đầy đủ
          // experiment_id/variant_id thật.
          //
          // Case Split URL (landing ở B, path khác A): B KHÔNG đọc được cache
          // của A (khác cache key) — dùng ab_exp/ab_variant trong URL (A gắn vào
          // lúc redirect) để publish đủ experiment_id/variant_id thật.
          var cached = getCachedContentExperiment();
          if (cached && cached.session_id) {
            publishExperiment(cached);
          } else {
            publishExperiment(buildExperimentData(
              urlExperimentId ? { experiment_id: urlExperimentId, variant_id: urlVariantId } : null
            ));
          }
          return;
        }

        if (!experiment) {
          return;
        }

        var action = resolveActionForVariant(experiment.variant_data, {
          refPageUrl:         pageUrl,
          refCurrentView:     currentView,
          baseUrlForRedirect: window.location.href,
          sourceQueryString:  window.location.search,
          experimentId:       experiment.experiment_id,
          variantId:          experiment.variant_id
        });

        if (!action) {
          console.warn('[ABStudio] Cannot resolve action for variant_data:', experiment);
          return;
        }

        var data = buildExperimentData(experiment);
        setCachedContentExperiment(buildCacheData(data, action, pageUrl));
        applyContentExperiment(action, data);
      }

      var EXPERIMENT_IS_VERSION_B = {
        'content': function() {
          // currentView !== null: đã redirect ?view= rồi (Duplicate Template)
          // hasAbControl: đang là variant (B) landing từ Split URL
          return currentView !== null || hasAbControl;
        },
      };

      // ── Link prefetch: apply cached view khi hover/click link ────────────────
      function getEligibleContentLink(link) {
        if (!link || !link.href || link.target || link.hasAttribute('download')) return null;

        var url = new URL(link.href, window.location.href);
        if (url.origin !== window.location.origin || url.searchParams.has('view')) return null;

        var targetPageUrl = getPageUrlFromUrl(url);
        if (targetPageUrl === pageUrl) return null;
        if ((PAGE_EXPERIMENT_TYPES[getPageCategory(targetPageUrl)] || []).indexOf('content') === -1) return null;

        return { url: url, page_url: targetPageUrl };
      }

      function applyCachedViewToLink(link) {
        var target = getEligibleContentLink(link);
        if (!target) return false;

        var cachedData = getCachedContentExperiment(target.page_url);
        if (!cachedData) return false;
        if (cachedData.action !== 'redirect') return true;

        var viewSuffix = getSamePathViewParam(cachedData.url, target.page_url);
        if (!viewSuffix) return true;

        target.url.searchParams.set('view', viewSuffix);
        link.href = target.url.toString();
        return true;
      }

      function getLinkFromEvent(event) {
        return event.target && event.target.closest && event.target.closest('a[href]');
      }

      document.addEventListener('click', function(event) {
        applyCachedViewToLink(getLinkFromEvent(event));
      }, true);

      function handlePriceResult(priceResult) {
        if (!priceResult) {
          publishNoActiveExperiment();
          return;
        }
        var experiment = priceResult.data && priceResult.data.getActiveExperiment;
        if (!experiment) {
          publishNoActiveExperiment();
          return;
        }
        handlePriceExperiment(experiment, false);
      }

      // Return true nếu content có data → không xử lý price
      // Return false nếu content null → tiếp tục xử lý price
      function handleContentResult(contentResult) {
        var isVersionBResolved = contentResult && contentResult.isVersionBResolved === true;
        var experiment = isVersionBResolved
          ? null
          : (contentResult && contentResult.data && contentResult.data.getActiveExperiment);

        // Đang ở trang B (sau redirect) → publish + reveal → không xử lý price
        if (isVersionBResolved) {
          handleContentExperiment(null, true);
          return true;
        }

        // Content null → reveal → tiếp tục xử lý price
        if (!experiment) {
          return false;
        }

        // Content có data → xử lý content → không xử lý price
        handleContentExperiment(experiment, false);
        return true;
      }

      // ══════════════════════════════════════════════════════════════════════════
      // MAIN FLOW
      // ══════════════════════════════════════════════════════════════════════════
      // homepage/collection/search: scan DOM apply giá từ cache của first page product
      applyPriceCacheToPage();

      // ── Early exit nếu không có experiment
      var pageCategory    = getPageCategory(pageUrl);
      var experimentTypes = PAGE_EXPERIMENT_TYPES[pageCategory] || [];
      if (experimentTypes.length === 0) {
        console.log('[ABStudio] No experiment types for pagea category: ' + pageCategory);
        publishNoActiveExperiment();
        return;
      }

      // ── Bước 1: Check content cache trước ────────────────────────────────────
      // Content cache redirect → không cần xử lý price (sắp redirect rồi)
      // Content cache stay + product page → không xử lý price (1 page 1 loại)
      // Content cache stay + page khác → tiếp tục apply price cache
      if (currentView === null && !hasAbControl && experimentTypes.indexOf('content') !== -1) {
        var cachedContentExperiment = getCachedContentExperiment();

        // Cache thiếu session_id (vd cache cũ từ lần chạy trước, hỏng dữ liệu) →
        // coi như cache miss, không dùng, để rơi xuống fetch mới bên dưới
        if (cachedContentExperiment && cachedContentExperiment.action && cachedContentExperiment.session_id) {
          if (cachedContentExperiment.action === 'redirect') {
            applyContentExperiment(
              { type: 'redirect', url: cachedContentExperiment.url },
              cachedContentExperiment
            );
            return; // redirect → không xử lý price
          }

          // stay
          applyContentExperiment({ type: 'stay' }, cachedContentExperiment);

          if (pageCategory === 'product') {
            return; // product page + content stay → không xử lý price
          }
          // page khác + content stay → tiếp tục apply price cache bên dưới
        }
      }

      // ── Bước 2: Apply price cache (KHÔNG call API) ────────────────────────────
      // product page: apply cache cho đúng product này nếu first page khớp
      // homepage/collection/search: apply cache cho product của first page
      if (pageCategory === 'product' && product_id) {
        var cachedPriceExperiment = getPriceExperimentCache(product_id);
        if (cachedPriceExperiment) {
          handlePriceExperiment(cachedPriceExperiment, true);
          return;
        }
      }

      // ── Bước 3: Parallel fetch ────────────────────────────────────────────────
      // Content + price fetch cùng lúc → tổng thời gian = max(content, price)
      // Content ưu tiên hơn price: content có data → bỏ price dù price có data

      Promise.all(experimentTypes.map(function(type) {
        if (type === 'price') {
          // Price chỉ fetch khi: product page + first page khớp + cache miss
          if (!product_id || firstPage !== pageUrl) return Promise.resolve(null);
          return fetchExperiment('price');
        }

        // Content: check isVersionB trước
        var checkVersionB = EXPERIMENT_IS_VERSION_B[type];
        if (checkVersionB && checkVersionB()) return Promise.resolve({ isVersionBResolved: true });
        return fetchExperiment(type);
      }))
      .then(function(results) {
        var contentResult = null;
        var priceResult   = null;
        // Tách content + price result
        experimentTypes.forEach(function(type, i) {
          if (type === 'content') contentResult = results[i];
          if (type === 'price')   priceResult   = results[i];
        });

        // Xử lý content trước → price sau
        var contentHandled = handleContentResult(contentResult);
        if (!contentHandled) {
          handlePriceResult(priceResult);
        }
      })
      .catch(function(err) {
        console.warn('[ABStudio] Main flow failed:', err);
        publishNoActiveExperiment();
      });
})();
