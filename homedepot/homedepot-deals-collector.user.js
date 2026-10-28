// ==UserScript==
// @name         Home Depot Deals Collector & Filter
// @namespace    https://www.homedepot.com/
// @version      1.3.2
// @description  Finds, filters, and saves all discounted and in-store clearance products across Home Depot departments into persistent browser memory, with live filtering, auto-page scanning, hide/unhide deals, and smooth dynamic scrolling dashboard.
// @author       kyxap | https://github.com/kyxap
// @match        https://*.homedepot.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    // PERMANENT STORAGE KEY (NEVER CHANGED ON VERSION UPDATE)
    const STORAGE_KEY = 'homedepot_deals_db_v1';
    const BACKUP_LS_KEY = 'homedepot_deals_db_backup_v1';
    const SETTINGS_KEY = 'homedepot_deals_settings_v1';
    const AUTOSCAN_KEY = 'thd_autoscan_state_v1';
    const CHUNK_SIZE = 36; // Render in batches for high performance

    // Default settings
    let settings = GM_getValue(SETTINGS_KEY, {
        hideNonDiscounts: false,
        minDiscountPercent: 0,
        autoCollect: true,
        highlightDeals: true
    });

    function saveSettings() {
        GM_setValue(SETTINGS_KEY, settings);
    }

    // Dual-Layer Storage: GM_getValue + localStorage backup with auto-merge
    function getDeals() {
        let gmDeals = {};
        let lsDeals = {};

        // 1. Read from GM_getValue
        try {
            gmDeals = GM_getValue(STORAGE_KEY, {}) || {};
        } catch (e) {
            console.warn('Failed to read deals from GM storage:', e);
        }

        // 2. Read from LocalStorage backup
        try {
            const rawLs = localStorage.getItem(BACKUP_LS_KEY);
            if (rawLs) {
                lsDeals = JSON.parse(rawLs) || {};
            }
        } catch (e) {
            console.warn('Failed to read deals from LocalStorage backup:', e);
        }

        // 3. Merge both databases (no duplicates by item.id)
        const merged = { ...lsDeals, ...gmDeals };

        // 4. Auto-sync if one storage was missing items
        const mergedCount = Object.keys(merged).length;
        if (mergedCount > Object.keys(gmDeals).length) {
            try { GM_setValue(STORAGE_KEY, merged); } catch (e) {}
        }
        if (mergedCount > Object.keys(lsDeals).length) {
            try { localStorage.setItem(BACKUP_LS_KEY, JSON.stringify(merged)); } catch (e) {}
        }

        return merged;
    }

    function saveDeals(deals) {
        try {
            GM_setValue(STORAGE_KEY, deals);
        } catch (e) {
            console.error('Failed to save deals to GM storage:', e);
        }

        try {
            localStorage.setItem(BACKUP_LS_KEY, JSON.stringify(deals));
        } catch (e) {
            console.warn('Failed to save backup to LocalStorage:', e);
        }
    }

    // Auto-Scan State in sessionStorage (persists across page reloads in same tab)
    function getAutoScanState() {
        try {
            const raw = sessionStorage.getItem(AUTOSCAN_KEY);
            return raw ? JSON.parse(raw) : null;
        } catch (e) {
            return null;
        }
    }

    function saveAutoScanState(state) {
        if (!state) {
            sessionStorage.removeItem(AUTOSCAN_KEY);
        } else {
            sessionStorage.setItem(AUTOSCAN_KEY, JSON.stringify(state));
        }
    }

    // Toast notification
    function showToast(message, isSuccess = true, duration = 3500) {
        let toast = document.getElementById('thd-toast-msg');
        if (!toast) {
            toast = document.createElement('div');
            toast.id = 'thd-toast-msg';
            Object.assign(toast.style, {
                position: 'fixed',
                top: '20px',
                right: '20px',
                zIndex: '10000000',
                padding: '12px 20px',
                borderRadius: '8px',
                color: '#fff',
                fontSize: '13px',
                fontWeight: 'bold',
                boxShadow: '0 6px 20px rgba(0,0,0,0.3)',
                transition: 'opacity 0.3s, transform 0.3s',
                pointerEvents: 'none'
            });
            document.body.appendChild(toast);
        }
        toast.style.background = isSuccess ? '#2e7d32' : '#c62828';
        toast.innerText = message;
        toast.style.opacity = '1';
        toast.style.transform = 'translateY(0)';
        setTimeout(() => {
            if (toast) {
                toast.style.opacity = '0';
                toast.style.transform = 'translateY(-10px)';
            }
        }, duration);
    }

    // Next page button locator
    function getNextPageButton() {
        const nextByAria = document.querySelector('a[aria-label="Skip to Next Page"]') ||
                           document.querySelector('a[aria-label*="Next Page"]') ||
                           document.querySelector('a[aria-label="Next" i]');
        if (nextByAria && isButtonUsable(nextByAria)) return nextByAria;

        const arrowSvg = document.querySelector('svg[data-testid="ArrowForwardIcon"]');
        if (arrowSvg) {
            const link = arrowSvg.closest('a');
            if (link && isButtonUsable(link)) return link;
        }

        const paginationLinks = document.querySelectorAll('nav[aria-label*="pagination" i] a, ul[class*="pagination"] a');
        if (paginationLinks && paginationLinks.length > 0) {
            const lastLink = paginationLinks[paginationLinks.length - 1];
            if (lastLink && isButtonUsable(lastLink)) return lastLink;
        }

        return null;
    }

    function isButtonUsable(btn) {
        if (!btn) return false;
        if (btn.hasAttribute('disabled')) return false;
        if (btn.getAttribute('aria-disabled') === 'true') return false;
        if (btn.classList.contains('disabled') || btn.classList.contains('sui-disabled')) return false;
        const href = btn.getAttribute('href');
        if (!href || href === '#' || href.startsWith('javascript:')) return false;
        return true;
    }

    // Auto-Scan Controller
    let isStepScheduled = false;

    function startAutoScan() {
        const state = {
            active: true,
            pageCount: 1,
            startTime: Date.now()
        };
        saveAutoScanState(state);
        updateAutoScanButton(true, 1);
        showToast('🚀 Auto-Scan started! Scanning catalog to the end...', true, 3000);
        processPods();
        scheduleNextPageStep();
    }

    function stopAutoScan(reason = 'Stopped by user') {
        const state = getAutoScanState();
        saveAutoScanState(null);
        isStepScheduled = false;
        updateAutoScanButton(false);
        showToast(`⏹️ Auto-Scan ${reason}. Scanned ${state ? state.pageCount : 1} page(s).`, false, 4000);
    }

    function scheduleNextPageStep() {
        if (isStepScheduled) return;
        isStepScheduled = true;

        const state = getAutoScanState();
        if (!state || !state.active) {
            isStepScheduled = false;
            return;
        }

        setTimeout(() => {
            window.scrollTo({ top: document.body.scrollHeight * 0.5, behavior: 'smooth' });
        }, 1000);

        setTimeout(() => {
            window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
            processPods();
        }, 2200);

        setTimeout(() => {
            isStepScheduled = false;
            const currentState = getAutoScanState();
            if (!currentState || !currentState.active) return;

            processPods();
            const nextBtn = getNextPageButton();

            if (nextBtn && isButtonUsable(nextBtn)) {
                currentState.pageCount = (currentState.pageCount || 1) + 1;
                saveAutoScanState(currentState);

                showToast(`⏭️ Loading Page ${currentState.pageCount}...`, true, 2500);

                const nextHref = nextBtn.href || nextBtn.getAttribute('href');
                const currentUrl = window.location.href;

                try {
                    nextBtn.click();
                } catch (e) {
                    console.warn('Click next failed:', e);
                }

                setTimeout(() => {
                    const checkState = getAutoScanState();
                    if (checkState && checkState.active && window.location.href === currentUrl) {
                        if (nextHref && !nextHref.startsWith('javascript:')) {
                            window.location.href = nextHref;
                        }
                    }
                }, 2500);
            } else {
                const totalPages = currentState.pageCount || 1;
                saveAutoScanState(null);
                updateAutoScanButton(false);
                showToast(`🎉 Auto-Scan Complete! Scanned ${totalPages} page(s).`, true, 5000);
                updatePillStats();
                openDashboardModal();
            }
        }, 3600);
    }

    function updateAutoScanButton(isRunning, pageNum = 1) {
        const btn = document.getElementById('thd-btn-autoscan');
        if (!btn) return;

        if (isRunning) {
            btn.innerText = `⏹️ Stop (${pageNum})`;
            btn.style.background = '#d93838';
            btn.style.borderColor = '#ff5c5c';
            btn.style.color = '#fff';
            btn.title = 'Click to Stop Auto-Scanning';
        } else {
            btn.innerText = '🚀 Auto-Scan';
            btn.style.background = '#00a854';
            btn.style.borderColor = '#00c853';
            btn.style.color = '#fff';
            btn.title = 'Auto-scan next pages to the end';
        }
    }

    // Extract current department / category from breadcrumbs or title
    function getCurrentDepartment() {
        const breadcrumbs = document.querySelectorAll('[data-component*="breadcrumbs"] .breadcrumb__item');
        if (breadcrumbs && breadcrumbs.length > 0) {
            const crumbs = Array.from(breadcrumbs)
                .map(b => b.innerText.replace('/', '').trim())
                .filter(b => b && b.toLowerCase() !== 'home');
            if (crumbs.length > 0) {
                return crumbs.join(' > ');
            }
        }
        const h1 = document.querySelector('h1');
        if (h1 && h1.innerText.trim()) {
            return h1.innerText.trim();
        }
        return document.title.split('-')[0].trim() || 'General';
    }

    // Parse price strings into clean numbers
    function parsePrice(text) {
        if (!text) return 0;
        const cleaned = text.replace(/[^0-9.]/g, '');
        const val = parseFloat(cleaned);
        return isNaN(val) ? 0 : val;
    }

    // Parse product pod element
    function parseProductPod(pod) {
        try {
            const linkElem = pod.querySelector('a[href*="/p/"]') || pod.querySelector('[data-testid="product-header"] a');
            if (!linkElem) return null;

            const relUrl = linkElem.getAttribute('href');
            if (!relUrl) return null;
            const fullUrl = relUrl.startsWith('http') ? relUrl : `https://www.homedepot.com${relUrl}`;

            const idAttr = pod.getAttribute('data-product-id');
            const idMatch = relUrl.match(/\/(\d{6,12})/);
            const id = idAttr || (idMatch ? idMatch[1] : (pod.getAttribute('clickid') || fullUrl));

            const titleElem = pod.querySelector('[data-testid="attribute-product-label"]') ||
                              pod.querySelector('[data-testid="product-header"] h3') ||
                              pod.querySelector('h3');
            const title = titleElem ? titleElem.innerText.trim() : 'Unknown Product';

            const brandElem = pod.querySelector('[data-testid="attribute-brandname-above"]') ||
                              pod.querySelector('[data-testid="attribute-brandname-inline"]') ||
                              pod.querySelector('.attribute-brandname');
            const brand = brandElem ? brandElem.innerText.trim() : '';

            let model = '';
            const allText = pod.innerText || '';
            const modelMatch = allText.match(/Model#\s*([A-Za-z0-9-_/]+)/i);
            if (modelMatch) {
                model = modelMatch[1].trim();
            }

            const imgElem = pod.querySelector('figure[data-testid="product-image__wrapper"] img') ||
                            pod.querySelector('img[src*="thdstatic.com/productImages/"]') ||
                            pod.querySelector('img');
            const image = imgElem ? (imgElem.getAttribute('src') || imgElem.currentSrc || '') : '';

            let rating = 0;
            let reviews = 0;
            const ratingsLink = pod.querySelector('[data-testid="product-pod__ratings-link"]');
            if (ratingsLink) {
                const starElem = ratingsLink.querySelector('[aria-label*="Star"]');
                if (starElem) {
                    const rMatch = starElem.getAttribute('aria-label').match(/([0-9.]+)/);
                    if (rMatch) rating = parseFloat(rMatch[1]);
                }
                const revMatch = ratingsLink.innerText.match(/\/\s*([0-9,]+)\)/);
                if (revMatch) {
                    reviews = parseInt(revMatch[1].replace(/,/g, ''), 10);
                }
            }

            const priceContainer = pod.querySelector('[data-testid="price-simple"]') ||
                                   pod.querySelector('[data-component*="price"]') ||
                                   pod;

            let currentPrice = 0;
            const dollarsElem = priceContainer.querySelector('.sui-text-3xl, .sui-text-4xl, [class*="text-3xl"]');
            if (dollarsElem) {
                const dText = dollarsElem.innerText.trim();
                const centsElem = dollarsElem.parentElement ? dollarsElem.parentElement.querySelector('.sui-text-xs:last-child') : null;
                const cText = centsElem ? centsElem.innerText.trim() : '00';
                currentPrice = parsePrice(`${dText}.${cText}`);
            }

            if (!currentPrice || currentPrice === 0) {
                const priceMatch = priceContainer.innerText.match(/\$([0-9,]+(\.[0-9]{2})?)/);
                if (priceMatch) {
                    currentPrice = parsePrice(priceMatch[1]);
                }
            }

            let originalPrice = 0;
            const lineThroughElem = priceContainer.querySelector('.sui-line-through, [class*="line-through"]');
            if (lineThroughElem) {
                originalPrice = parsePrice(lineThroughElem.innerText);
            }

            let savedAmount = 0;
            let discountPercent = 0;
            const successElem = priceContainer.querySelector('.sui-text-success, [class*="text-success"]');
            if (successElem) {
                const saveText = successElem.innerText;
                const saveDollarMatch = saveText.match(/Save\s*\$([0-9,.]+)/i);
                if (saveDollarMatch) {
                    savedAmount = parsePrice(saveDollarMatch[1]);
                }
                const savePercentMatch = saveText.match(/\(([0-9.]+)%\)/);
                if (savePercentMatch) {
                    discountPercent = parseFloat(savePercentMatch[1]);
                }
            }

            if (originalPrice > currentPrice && currentPrice > 0) {
                if (savedAmount === 0) savedAmount = Math.round((originalPrice - currentPrice) * 100) / 100;
                if (discountPercent === 0) discountPercent = Math.round(((originalPrice - currentPrice) / originalPrice) * 100);
            } else if (originalPrice === 0 && savedAmount > 0 && currentPrice > 0) {
                originalPrice = Math.round((currentPrice + savedAmount) * 100) / 100;
                if (discountPercent === 0) discountPercent = Math.round((savedAmount / originalPrice) * 100);
            }

            // In-Store Clearance detection
            const isInStoreClearance = allText.includes('In-Store Clearance') ||
                                       allText.includes('See In-Store Clearance Price') ||
                                       !!pod.querySelector('img[src*="Value-Pricing-Clearance"], [data-component*="In-Store Clearance"], [data-component*="podMessageIn-Store Clearance"]');

            let storeStock = '';
            const storeClearanceElem = pod.querySelector('[data-component*="podMessageIn-Store Clearance"]') ||
                                       pod.querySelector('#check-nearby-store');
            if (storeClearanceElem) {
                storeStock = storeClearanceElem.innerText.replace(/\s+/g, ' ').trim();
            } else if (isInStoreClearance) {
                const storeMatch = allText.match(/In-Store Clearance:\s*([^\n\r]+)/i);
                if (storeMatch) {
                    storeStock = storeMatch[1].trim();
                }
            }

            const isSpecialBuy = !!pod.querySelector('div[style*="Special-Buy"], img[src*="Special-Buy"]') ||
                                 allText.includes('Special Buy');
            const isClearance = allText.toLowerCase().includes('clearance') || isInStoreClearance;

            const hasDiscount = (savedAmount > 0 || discountPercent > 0 || (originalPrice > currentPrice && currentPrice > 0) || isInStoreClearance);

            return {
                id,
                title: title || 'Home Depot Product',
                brand: brand || '',
                model: model || '',
                url: fullUrl,
                image: image || '',
                currentPrice: currentPrice || 0,
                originalPrice: originalPrice || 0,
                savedAmount: savedAmount || 0,
                discountPercent: discountPercent || 0,
                rating: rating || 0,
                reviews: reviews || 0,
                isSpecialBuy: !!isSpecialBuy,
                isClearance: !!isClearance,
                isInStoreClearance: !!isInStoreClearance,
                storeStock: storeStock || '',
                hasDiscount: !!hasDiscount,
                isDismissed: false,
                department: getCurrentDepartment(),
                collectedAt: new Date().toISOString()
            };
        } catch (err) {
            console.error('Error parsing product pod:', err);
            return null;
        }
    }

    // Inject visual badge & handle hiding
    function processPods() {
        const pods = document.querySelectorAll('[data-testid="product-pod"], div[data-component*="ProductPod"]');
        let newDealsFound = 0;
        let dealsDb = settings.autoCollect ? getDeals() : null;

        pods.forEach(pod => {
            const item = parseProductPod(pod);
            if (!item) return;

            const existingBadge = pod.querySelector('.thd-deal-tag');
            if (existingBadge) existingBadge.remove();

            if (item.hasDiscount) {
                if (settings.highlightDeals) {
                    const badge = document.createElement('div');
                    badge.className = 'thd-deal-tag';

                    if (item.isInStoreClearance && item.discountPercent === 0) {
                        badge.innerHTML = `🟡 <strong>IN-STORE CLEARANCE</strong>${item.storeStock ? `<br><span style="font-size:10px; font-weight:normal;">${item.storeStock}</span>` : ''}`;
                        Object.assign(badge.style, {
                            position: 'absolute',
                            top: '8px',
                            left: '8px',
                            backgroundColor: '#ffd600',
                            color: '#111',
                            border: '1px solid #c99700',
                            padding: '4px 8px',
                            borderRadius: '4px',
                            fontSize: '11px',
                            fontWeight: 'bold',
                            zIndex: '20',
                            boxShadow: '0 2px 6px rgba(0,0,0,0.3)',
                            pointerEvents: 'none',
                            lineHeight: '1.2'
                        });
                    } else {
                        badge.innerHTML = `🔥 <strong>-${item.discountPercent}%</strong> (Save $${item.savedAmount.toFixed(2)})`;
                        Object.assign(badge.style, {
                            position: 'absolute',
                            top: '8px',
                            left: '8px',
                            backgroundColor: '#e05a00',
                            color: '#fff',
                            padding: '3px 8px',
                            borderRadius: '4px',
                            fontSize: '11px',
                            fontWeight: 'bold',
                            zIndex: '20',
                            boxShadow: '0 2px 5px rgba(0,0,0,0.25)',
                            pointerEvents: 'none'
                        });
                    }

                    pod.style.position = 'relative';
                    pod.prepend(badge);
                }

                if (settings.autoCollect && dealsDb) {
                    if (!dealsDb[item.id]) {
                        newDealsFound++;
                        dealsDb[item.id] = item;
                    } else {
                        item.isDismissed = dealsDb[item.id].isDismissed || false;
                        dealsDb[item.id] = item;
                    }
                }
            }

            const passesPercent = (item.isInStoreClearance && item.discountPercent === 0) ? true : (item.discountPercent >= settings.minDiscountPercent);
            const shouldHide = settings.hideNonDiscounts && (!item.hasDiscount || !passesPercent);

            const slideParent = pod.closest('.swiper-slide') || pod;
            if (shouldHide) {
                slideParent.style.display = 'none';
            } else {
                slideParent.style.display = '';
            }
        });

        if (settings.autoCollect && dealsDb && newDealsFound > 0) {
            saveDeals(dealsDb);
            updatePillStats();
        }
    }

    // Floating Pill Widget
    function createPill() {
        if (document.getElementById('thd-deals-pill')) return;

        const autoState = getAutoScanState();
        const isRunning = autoState && autoState.active;

        const pill = document.createElement('div');
        pill.id = 'thd-deals-pill';
        pill.innerHTML = `
            <div id="thd-pill-bar" style="display: flex; align-items: center; gap: 8px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">
                <span style="font-size: 16px;">🏷️</span>
                <span style="font-weight: bold; color: #fff;">Deals Hunter</span>
                <span id="thd-pill-counter" style="background: #e05a00; color: #fff; padding: 2px 7px; border-radius: 12px; font-size: 11px; font-weight: 700;">0 saved</span>
                <button id="thd-btn-filter" title="Toggle hiding non-discounted products" style="border: 1px solid #ff7700; background: ${settings.hideNonDiscounts ? '#ff7700' : 'rgba(255,255,255,0.1)'}; color: #fff; padding: 4px 8px; border-radius: 4px; font-size: 11px; cursor: pointer;">
                    ${settings.hideNonDiscounts ? '✅ Discounts Only' : '⚡ Show Discounts Only'}
                </button>
                <button id="thd-btn-autoscan" title="Auto-scan all pages to the end" style="border: 1px solid ${isRunning ? '#ff5c5c' : '#00c853'}; background: ${isRunning ? '#d93838' : '#00a854'}; color: #fff; padding: 4px 10px; border-radius: 4px; font-size: 11px; font-weight: bold; cursor: pointer;">
                    ${isRunning ? `⏹️ Stop (${autoState.pageCount || 1})` : '🚀 Auto-Scan'}
                </button>
                <button id="thd-btn-hub" title="Open Deals Dashboard" style="border: none; background: #e05a00; color: #fff; padding: 4px 10px; border-radius: 4px; font-size: 11px; font-weight: bold; cursor: pointer;">
                    📊 Deals Hub
                </button>
                <button id="thd-btn-pill-min" title="Minimize Pill" style="background: transparent; border: none; color: #888; cursor: pointer; font-size: 14px; margin-left: 4px;">✕</button>
            </div>
        `;

        Object.assign(pill.style, {
            position: 'fixed',
            bottom: '20px',
            right: '20px',
            backgroundColor: '#1c1c1e',
            color: '#fff',
            padding: '8px 12px',
            borderRadius: '24px',
            boxShadow: '0 4px 16px rgba(0,0,0,0.35)',
            zIndex: '999999',
            fontSize: '12px',
            border: '1px solid #333'
        });

        document.body.appendChild(pill);

        pill.querySelector('#thd-btn-filter').addEventListener('click', () => {
            settings.hideNonDiscounts = !settings.hideNonDiscounts;
            saveSettings();
            pill.querySelector('#thd-btn-filter').style.background = settings.hideNonDiscounts ? '#ff7700' : 'rgba(255,255,255,0.1)';
            pill.querySelector('#thd-btn-filter').innerText = settings.hideNonDiscounts ? '✅ Discounts Only' : '⚡ Show Discounts Only';
            processPods();
        });

        pill.querySelector('#thd-btn-autoscan').addEventListener('click', () => {
            const currentAuto = getAutoScanState();
            if (currentAuto && currentAuto.active) {
                stopAutoScan();
            } else {
                startAutoScan();
            }
        });

        pill.querySelector('#thd-btn-hub').addEventListener('click', () => {
            openDashboardModal();
        });

        pill.querySelector('#thd-btn-pill-min').addEventListener('click', () => {
            pill.style.display = 'none';
            createMiniReopenButton();
        });

        updatePillStats();
    }

    function createMiniReopenButton() {
        if (document.getElementById('thd-deals-reopen')) return;
        const btn = document.createElement('button');
        btn.id = 'thd-deals-reopen';
        btn.innerText = '🏷️ Deals';
        Object.assign(btn.style, {
            position: 'fixed',
            bottom: '20px',
            right: '20px',
            backgroundColor: '#e05a00',
            color: '#fff',
            border: 'none',
            padding: '6px 12px',
            borderRadius: '16px',
            boxShadow: '0 3px 10px rgba(0,0,0,0.3)',
            zIndex: '999999',
            fontSize: '12px',
            fontWeight: 'bold',
            cursor: 'pointer'
        });
        btn.addEventListener('click', () => {
            btn.remove();
            const pill = document.getElementById('thd-deals-pill');
            if (pill) pill.style.display = '';
            else createPill();
        });
        document.body.appendChild(btn);
    }

    function updatePillStats() {
        const counter = document.getElementById('thd-pill-counter');
        if (!counter) return;
        const deals = getDeals();
        const count = Object.keys(deals).length;
        counter.innerText = `${count} saved`;
    }

    // Modal Deals Dashboard inside Home Depot with Dynamic Infinite Scroll & Hide/Unhide
    function openDashboardModal() {
        const existing = document.getElementById('thd-dashboard-modal');
        if (existing) existing.remove();

        const dealsObj = getDeals();
        let dealsList = Object.values(dealsObj);
        let showDismissed = false;

        const modal = document.createElement('div');
        modal.id = 'thd-dashboard-modal';
        Object.assign(modal.style, {
            position: 'fixed',
            top: '0',
            left: '0',
            width: '100vw',
            height: '100vh',
            backgroundColor: 'rgba(0, 0, 0, 0.75)',
            zIndex: '1000000',
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
            fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
        });

        modal.innerHTML = `
            <style>
                #thd-dashboard-modal, #thd-dashboard-modal * {
                    box-sizing: border-box !important;
                }
                #thd-grid-container {
                    flex: 1 1 0% !important;
                    min-height: 0 !important;
                    overflow-y: auto !important;
                    padding: 20px !important;
                    display: grid !important;
                    grid-template-columns: repeat(auto-fill, minmax(270px, 1fr)) !important;
                    gap: 16px !important;
                    align-content: start !important;
                    width: 100% !important;
                }
                .thd-card-item {
                    background: #24242e !important;
                    border-radius: 8px !important;
                    overflow: hidden !important;
                    display: flex !important;
                    flex-direction: column !important;
                    position: relative !important;
                    box-sizing: border-box !important;
                    min-height: 430px !important;
                    height: 430px !important;
                    width: 100% !important;
                    flex-shrink: 0 !important;
                    transition: transform 0.2s, box-shadow 0.2s, opacity 0.2s !important;
                }
                .thd-card-item:hover {
                    transform: translateY(-2px) !important;
                    box-shadow: 0 6px 20px rgba(0,0,0,0.5) !important;
                }
                .thd-card-img-wrap {
                    background: #ffffff !important;
                    height: 180px !important;
                    min-height: 180px !important;
                    max-height: 180px !important;
                    width: 100% !important;
                    flex-shrink: 0 !important;
                    display: flex !important;
                    align-items: center !important;
                    justify-content: center !important;
                    overflow: hidden !important;
                    padding: 10px !important;
                    position: relative !important;
                }
                .thd-card-img-wrap img {
                    max-height: 160px !important;
                    max-width: 90% !important;
                    width: auto !important;
                    height: auto !important;
                    object-fit: contain !important;
                    display: block !important;
                    margin: 0 auto !important;
                }
                .thd-card-body {
                    padding: 12px !important;
                    flex: 1 1 auto !important;
                    min-height: 0 !important;
                    display: flex !important;
                    flex-direction: column !important;
                    justify-content: space-between !important;
                }
                .thd-card-brand {
                    font-size: 11px !important;
                    font-weight: bold !important;
                    text-transform: uppercase !important;
                    line-height: 1.2 !important;
                    white-space: nowrap !important;
                    overflow: hidden !important;
                    text-overflow: ellipsis !important;
                }
                .thd-card-title {
                    color: #ffffff !important;
                    text-decoration: none !important;
                    font-size: 13px !important;
                    font-weight: 600 !important;
                    margin: 6px 0 !important;
                    line-height: 1.35 !important;
                    display: -webkit-box !important;
                    -webkit-line-clamp: 2 !important;
                    -webkit-box-orient: vertical !important;
                    overflow: hidden !important;
                    height: 36px !important;
                    max-height: 36px !important;
                }
                .thd-card-dept {
                    font-size: 11px !important;
                    color: #888888 !important;
                    margin-bottom: 6px !important;
                    white-space: nowrap !important;
                    overflow: hidden !important;
                    text-overflow: ellipsis !important;
                }
                .thd-card-stock {
                    font-size: 11px !important;
                    color: #ffd600 !important;
                    background: rgba(255,214,0,0.1) !important;
                    border: 1px solid rgba(255,214,0,0.3) !important;
                    border-radius: 4px !important;
                    padding: 3px 6px !important;
                    margin-bottom: 6px !important;
                    line-height: 1.2 !important;
                    white-space: nowrap !important;
                    overflow: hidden !important;
                    text-overflow: ellipsis !important;
                }
                .thd-card-price-row {
                    margin-top: auto !important;
                    padding-top: 8px !important;
                    border-top: 1px solid #333342 !important;
                    display: flex !important;
                    align-items: baseline !important;
                    justify-content: space-between !important;
                }
                .thd-card-btn-view {
                    margin-top: 8px !important;
                    display: block !important;
                    text-align: center !important;
                    background: #323240 !important;
                    color: #ffffff !important;
                    text-decoration: none !important;
                    padding: 6px 0 !important;
                    border-radius: 4px !important;
                    font-size: 12px !important;
                    font-weight: bold !important;
                    transition: background 0.2s !important;
                }
                .thd-card-btn-view:hover {
                    background: #e05a00 !important;
                }
            </style>
            <div style="background: #1e1e24; color: #f0f0f0; width: 92vw; max-width: 1350px; height: 90vh; border-radius: 12px; display: flex; flex-direction: column; overflow: hidden; box-shadow: 0 10px 40px rgba(0,0,0,0.6);">
                <!-- Header -->
                <div style="background: #141418; padding: 14px 20px; display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid #2d2d38; flex-shrink: 0;">
                    <div style="display: flex; align-items: center; gap: 10px;">
                        <span style="font-size: 24px;">🏷️</span>
                        <div>
                            <h2 style="margin: 0; font-size: 18px; color: #fff;">Home Depot Saved Deals Hub</h2>
                            <p id="thd-modal-stats-text" style="margin: 2px 0 0; font-size: 12px; color: #aaa;">Total in database: ${dealsList.length}</p>
                        </div>
                    </div>
                    <div style="display: flex; align-items: center; gap: 8px;">
                        <button id="thd-btn-export-html" style="background: #e05a00; color: #fff; border: none; padding: 7px 12px; border-radius: 6px; font-weight: bold; cursor: pointer; font-size: 12px;">📥 HTML Report</button>
                        <button id="thd-btn-export-json" style="background: #2a2a35; color: #ccc; border: 1px solid #444; padding: 7px 10px; border-radius: 6px; cursor: pointer; font-size: 12px;">Export JSON</button>
                        <label for="thd-file-import-json" style="background: #243528; color: #4cd964; border: 1px solid #3c5c3c; padding: 6px 10px; border-radius: 6px; cursor: pointer; font-size: 12px; font-weight: bold; display: flex; align-items: center; gap: 4px;">
                            📥 Import JSON/HTML
                            <input type="file" id="thd-file-import-json" accept=".json,.html" style="display: none;">
                        </label>
                        <button id="thd-btn-clear-db" style="background: #3a1e1e; color: #ff6b6b; border: 1px solid #5a2a2a; padding: 7px 10px; border-radius: 6px; cursor: pointer; font-size: 12px;">🗑️ Clear DB</button>
                        <button id="thd-btn-close-modal" style="background: transparent; border: none; color: #bbb; font-size: 20px; cursor: pointer; padding: 4px 8px;">✕</button>
                    </div>
                </div>

                <!-- Filters Bar -->
                <div style="background: #18181f; padding: 12px 20px; display: flex; flex-wrap: wrap; align-items: center; gap: 12px; border-bottom: 1px solid #2d2d38; flex-shrink: 0;">
                    <input type="text" id="thd-search-input" placeholder="🔍 Search brand, title, model..." style="background: #24242e; border: 1px solid #3c3c4c; color: #fff; padding: 6px 12px; border-radius: 6px; font-size: 13px; width: 220px;">

                    <div style="display: flex; align-items: center; gap: 6px;">
                        <label style="font-size: 12px; color: #bbb;">Deal Type:</label>
                        <select id="thd-type-select" style="background: #24242e; border: 1px solid #3c3c4c; color: #fff; padding: 6px 10px; border-radius: 6px; font-size: 12px;">
                            <option value="ALL">All Deals</option>
                            <option value="ONLINE">🔥 Online Discounts</option>
                            <option value="INSTORE">🟡 In-Store Clearance</option>
                        </select>
                    </div>

                    <div style="display: flex; align-items: center; gap: 6px;">
                        <label style="font-size: 12px; color: #bbb;">Department:</label>
                        <select id="thd-dept-select" style="background: #24242e; border: 1px solid #3c3c4c; color: #fff; padding: 6px 10px; border-radius: 6px; font-size: 12px; max-width: 170px;">
                            <option value="ALL">All Departments</option>
                        </select>
                    </div>

                    <div style="display: flex; align-items: center; gap: 6px;">
                        <label style="font-size: 12px; color: #bbb;">Min %:</label>
                        <input type="range" id="thd-min-slider" min="0" max="80" step="5" value="0" style="cursor: pointer; width: 80px;">
                        <span id="thd-min-slider-label" style="font-size: 12px; font-weight: bold; color: #ff9800; min-width: 28px;">0%</span>
                    </div>

                    <div style="display: flex; align-items: center; gap: 6px;">
                        <label style="font-size: 12px; color: #bbb;">Sort:</label>
                        <select id="thd-sort-select" style="background: #24242e; border: 1px solid #3c3c4c; color: #fff; padding: 6px 10px; border-radius: 6px; font-size: 12px;">
                            <option value="discount_desc">Highest Discount %</option>
                            <option value="saved_desc">Highest $ Saved</option>
                            <option value="price_asc">Price: Low to High</option>
                            <option value="price_desc">Price: High to Low</option>
                            <option value="rating_desc">Highest Rated</option>
                            <option value="date_desc">Newest Added</option>
                        </select>
                    </div>

                    <!-- Hide / Show Hidden Controls -->
                    <button id="thd-btn-toggle-hidden" title="Toggle showing hidden/dismissed deals" style="background: #24242e; border: 1px solid #4a4a5e; color: #ffb300; padding: 6px 10px; border-radius: 6px; font-size: 12px; font-weight: bold; cursor: pointer;">
                        👁️ Show Hidden (0)
                    </button>
                    <button id="thd-btn-unhide-all" title="Restore all hidden deals" style="display: none; background: #2a2a35; border: 1px solid #555; color: #4cd964; padding: 6px 10px; border-radius: 6px; font-size: 12px; cursor: pointer;">
                        ↩️ Unhide All
                    </button>

                    <div style="margin-left: auto; font-size: 12px; color: #888;" id="thd-filtered-count-label">
                        Showing 0 items
                    </div>
                </div>

                <!-- Products Grid Container with Dynamic Chunked Loading -->
                <div id="thd-grid-container">
                </div>
            </div>
        `;

        document.body.appendChild(modal);

        // Populate Departments dropdown
        const deptSelect = modal.querySelector('#thd-dept-select');
        const departments = [...new Set(dealsList.map(d => d.department || 'General'))].sort();
        departments.forEach(dept => {
            const opt = document.createElement('option');
            opt.value = dept;
            opt.innerText = dept;
            deptSelect.appendChild(opt);
        });

        // Dynamic Chunked Rendering State
        let currentFilteredList = [];
        let currentlyRendered = 0;
        const gridContainer = modal.querySelector('#thd-grid-container');

        function updateHiddenButtonState() {
            const hiddenCount = dealsList.filter(d => d.isDismissed).length;
            const toggleBtn = modal.querySelector('#thd-btn-toggle-hidden');
            const unhideAllBtn = modal.querySelector('#thd-btn-unhide-all');

            if (showDismissed) {
                toggleBtn.innerText = `👁️ Viewing All (${hiddenCount} hidden)`;
                toggleBtn.style.background = '#e05a00';
                toggleBtn.style.color = '#fff';
            } else {
                toggleBtn.innerText = `👁️ Show Hidden (${hiddenCount})`;
                toggleBtn.style.background = '#24242e';
                toggleBtn.style.color = '#ffb300';
            }

            if (unhideAllBtn) {
                unhideAllBtn.style.display = hiddenCount > 0 ? 'inline-block' : 'none';
            }
        }

        function createCardHTML(item) {
            const isHidden = !!item.isDismissed;
            const isClearance = !!item.isInStoreClearance;
            const discPct = item.discountPercent || 0;
            const savedAmt = (item.savedAmount || 0).toFixed(2);
            const currPrice = (item.currentPrice || 0).toFixed(2);
            const origPrice = (item.originalPrice || 0).toFixed(2);

            let ribbonText = '';
            let ribbonBg = '#e05a00';
            let ribbonColor = '#fff';

            if (isClearance) {
                ribbonBg = '#ffd600';
                ribbonColor = '#111';
                ribbonText = `🟡 IN-STORE CLEARANCE${isHidden ? ' • HIDDEN' : ''}`;
            } else {
                ribbonText = `-${discPct}% (Save $${savedAmt})${isHidden ? ' • HIDDEN' : ''}`;
            }

            if (isHidden) {
                ribbonBg = '#555';
                ribbonColor = '#fff';
            }

            return `
                <div class="thd-card-item" data-id="${item.id}" style="border: 1px solid ${isHidden ? '#553333' : (isClearance ? '#ffd600' : '#333342')}; opacity: ${isHidden ? '0.6' : '1'};">
                    <!-- Ribbon -->
                    <div style="position: absolute; top: 10px; left: 10px; background: ${ribbonBg}; color: ${ribbonColor}; padding: 3px 8px; border-radius: 4px; font-size: 11px; font-weight: bold; z-index: 2; box-shadow: 0 2px 5px rgba(0,0,0,0.3);">
                        ${ribbonText}
                    </div>

                    <!-- Top right actions -->
                    <div style="position: absolute; top: 8px; right: 8px; display: flex; gap: 4px; z-index: 2;">
                        <button class="thd-card-hide-btn" data-id="${item.id}" title="${isHidden ? 'Unhide deal' : 'Hide / dismiss deal'}" style="background: rgba(0,0,0,0.75); border: 1px solid #555; color: ${isHidden ? '#4cd964' : '#ff9800'}; border-radius: 4px; padding: 2px 7px; font-size: 11px; font-weight: bold; cursor: pointer;">
                            ${isHidden ? '↩️ Unhide' : '👁️ Hide'}
                        </button>
                        <button class="thd-card-del-btn" data-id="${item.id}" title="Permanently delete from database" style="background: rgba(0,0,0,0.75); border: 1px solid #555; color: #ff6b6b; border-radius: 4px; padding: 2px 6px; font-size: 11px; font-weight: bold; cursor: pointer;">
                            ✕
                        </button>
                    </div>

                    <!-- Image -->
                    <div class="thd-card-img-wrap">
                        <img src="${item.image || 'https://via.placeholder.com/300?text=No+Image'}" alt="${item.title}">
                    </div>

                    <!-- Details -->
                    <div class="thd-card-body">
                        <div>
                            <div class="thd-card-brand" style="color: ${isClearance ? '#ffd600' : '#e05a00'};">
                                ${item.brand || 'Home Depot'} ${item.model ? `• ${item.model}` : ''}
                            </div>
                            <a href="${item.url}" target="_blank" rel="noopener noreferrer" class="thd-card-title" title="${item.title}">
                                ${item.title}
                            </a>
                            <div class="thd-card-dept">
                                📁 ${item.department || 'General'}
                            </div>

                            ${item.storeStock ? `
                                <div class="thd-card-stock">
                                    📍 ${item.storeStock}
                                </div>
                            ` : ''}
                        </div>

                        <div>
                            <!-- Price Section -->
                            <div class="thd-card-price-row">
                                <div>
                                    <span style="font-size: 18px; font-weight: bold; color: ${isClearance ? '#ffd600' : '#4cd964'};">$${currPrice}</span>
                                    ${item.originalPrice > 0 ? `<span style="font-size: 12px; color: #888; text-decoration: line-through; margin-left: 6px;">$${origPrice}</span>` : ''}
                                    ${isClearance ? `<div style="font-size: 10px; color: #ffd600; font-weight: bold;">In-Store Markdown</div>` : ''}
                                </div>
                                ${item.rating > 0 ? `<div style="font-size: 11px; color: #ffb300;">⭐ ${item.rating} (${item.reviews})</div>` : ''}
                            </div>

                            <!-- Open Button -->
                            <a href="${item.url}" target="_blank" rel="noopener noreferrer" class="thd-card-btn-view">
                                View Deal on Home Depot ↗
                            </a>
                        </div>
                    </div>
                </div>
            `;
        }

        function bindCardEvents(container) {
            container.querySelectorAll('.thd-card-hide-btn').forEach(btn => {
                btn.onclick = (e) => {
                    e.stopPropagation();
                    const id = btn.getAttribute('data-id');
                    if (dealsObj[id]) {
                        dealsObj[id].isDismissed = !dealsObj[id].isDismissed;
                        saveDeals(dealsObj);
                        dealsList = Object.values(dealsObj);
                        renderGrid();
                    }
                };
            });

            container.querySelectorAll('.thd-card-del-btn').forEach(btn => {
                btn.onclick = (e) => {
                    e.stopPropagation();
                    const id = btn.getAttribute('data-id');
                    delete dealsObj[id];
                    saveDeals(dealsObj);
                    dealsList = Object.values(dealsObj);
                    updatePillStats();
                    renderGrid();
                };
            });
        }

        function appendNextChunk() {
            if (currentlyRendered >= currentFilteredList.length) return;

            const nextBatch = currentFilteredList.slice(currentlyRendered, currentlyRendered + CHUNK_SIZE);
            if (nextBatch.length === 0) return;

            const html = nextBatch.map(createCardHTML).join('');
            gridContainer.insertAdjacentHTML('beforeend', html);

            currentlyRendered += nextBatch.length;
            modal.querySelector('#thd-filtered-count-label').innerText =
                `Showing ${currentlyRendered} of ${currentFilteredList.length} items (Total in DB: ${dealsList.length})`;

            bindCardEvents(gridContainer);
        }

        function renderGrid() {
            updateHiddenButtonState();

            const searchTerm = modal.querySelector('#thd-search-input').value.toLowerCase().trim();
            const selectedDept = deptSelect.value;
            const selectedType = modal.querySelector('#thd-type-select').value;
            const minDisc = parseInt(modal.querySelector('#thd-min-slider').value, 10);
            const sortMode = modal.querySelector('#thd-sort-select').value;

            currentFilteredList = dealsList.filter(item => {
                const isHidden = !!item.isDismissed;
                if (!showDismissed && isHidden) return false;

                if (selectedType === 'INSTORE' && !item.isInStoreClearance) return false;
                if (selectedType === 'ONLINE' && item.isInStoreClearance) return false;

                // Min discount % filter applies to online percentage deals
                if (minDisc > 0) {
                    if (item.isInStoreClearance && (item.discountPercent || 0) === 0) {
                        // Allow In-Store clearance to show unless specific type is chosen
                    } else if ((item.discountPercent || 0) < minDisc) {
                        return false;
                    }
                }

                if (selectedDept !== 'ALL' && item.department !== selectedDept) return false;
                if (searchTerm) {
                    const matchTitle = (item.title || '').toLowerCase().includes(searchTerm);
                    const matchBrand = (item.brand || '').toLowerCase().includes(searchTerm);
                    const matchModel = (item.model || '').toLowerCase().includes(searchTerm);
                    if (!matchTitle && !matchBrand && !matchModel) return false;
                }
                return true;
            });

            // Sorting
            currentFilteredList.sort((a, b) => {
                if (sortMode === 'discount_desc') return (b.discountPercent || 0) - (a.discountPercent || 0);
                if (sortMode === 'saved_desc') return (b.savedAmount || 0) - (a.savedAmount || 0);
                if (sortMode === 'price_asc') return (a.currentPrice || 0) - (b.currentPrice || 0);
                if (sortMode === 'price_desc') return (b.currentPrice || 0) - (a.currentPrice || 0);
                if (sortMode === 'rating_desc') return (b.rating || 0) - (a.rating || 0);
                if (sortMode === 'date_desc') return new Date(b.collectedAt || 0) - new Date(a.collectedAt || 0);
                return 0;
            });

            // Reset container and render first chunk
            gridContainer.innerHTML = '';
            currentlyRendered = 0;
            gridContainer.scrollTop = 0;

            if (currentFilteredList.length === 0) {
                gridContainer.innerHTML = `
                    <div style="grid-column: 1 / -1; text-align: center; padding: 60px 20px; color: #888;">
                        <span style="font-size: 40px; display: block; margin-bottom: 10px;">🔍</span>
                        <h3 style="margin: 0; color: #bbb;">No matching deals found</h3>
                        <p style="margin: 6px 0 0; font-size: 13px;">Browse categories or adjust your filters above.</p>
                    </div>
                `;
                modal.querySelector('#thd-filtered-count-label').innerText = `Showing 0 of ${dealsList.length} items`;
                return;
            }

            appendNextChunk();
        }

        // Infinite dynamic scroll listener
        gridContainer.addEventListener('scroll', () => {
            if (gridContainer.scrollTop + gridContainer.clientHeight >= gridContainer.scrollHeight - 350) {
                appendNextChunk();
            }
        });

        // Filter event listeners
        modal.querySelector('#thd-search-input').addEventListener('input', renderGrid);
        modal.querySelector('#thd-type-select').addEventListener('change', renderGrid);
        deptSelect.addEventListener('change', renderGrid);
        modal.querySelector('#thd-min-slider').addEventListener('input', (e) => {
            modal.querySelector('#thd-min-slider-label').innerText = `${e.target.value}%`;
            renderGrid();
        });
        modal.querySelector('#thd-sort-select').addEventListener('change', renderGrid);

        // Hide / Unhide Toolbar Handlers
        modal.querySelector('#thd-btn-toggle-hidden').addEventListener('click', () => {
            showDismissed = !showDismissed;
            renderGrid();
        });

        modal.querySelector('#thd-btn-unhide-all').addEventListener('click', () => {
            if (confirm('Unhide and restore all deals in the database?')) {
                dealsList.forEach(item => {
                    item.isDismissed = false;
                    if (dealsObj[item.id]) dealsObj[item.id].isDismissed = false;
                });
                saveDeals(dealsObj);
                renderGrid();
            }
        });

        // Header Action Listeners
        modal.querySelector('#thd-btn-close-modal').addEventListener('click', () => modal.remove());
        modal.addEventListener('click', (e) => {
            if (e.target === modal) modal.remove();
        });

        modal.querySelector('#thd-btn-clear-db').addEventListener('click', () => {
            if (confirm('Are you sure you want to delete all saved deals?')) {
                saveDeals({});
                dealsList = [];
                updatePillStats();
                renderGrid();
            }
        });

        modal.querySelector('#thd-btn-export-json').addEventListener('click', () => {
            downloadBlob(JSON.stringify(dealsList, null, 2), 'homedepot-deals.json', 'application/json');
        });

        modal.querySelector('#thd-btn-export-html').addEventListener('click', () => {
            const htmlContent = generateStandaloneDashboardHTML(dealsList);
            downloadBlob(htmlContent, `homedepot-deals-${new Date().toISOString().slice(0, 10)}.html`, 'text/html');
        });

        // Import JSON backup listener
        const importInput = modal.querySelector('#thd-file-import-json');
        if (importInput) {
            importInput.addEventListener('change', (e) => {
                const file = e.target.files[0];
                if (!file) return;
                const reader = new FileReader();
                reader.onload = (evt) => {
                    try {
                        let imported;
                        const content = evt.target.result;
                        if (file.name.endsWith('.html') || content.includes('const DEALS =')) {
                            const match = content.match(/const DEALS =\s*(\[\s*\{[\s\S]*?\}\s*\]);/);
                            if (match) {
                                imported = JSON.parse(match[1]);
                            } else {
                                throw new Error('Could not find deals data inside the HTML file.');
                            }
                        } else {
                            imported = JSON.parse(content);
                        }

                        const list = Array.isArray(imported) ? imported : Object.values(imported);
                        let importedCount = 0;
                        list.forEach(item => {
                            if (item && item.id) {
                                dealsObj[item.id] = item;
                                importedCount++;
                            }
                        });
                        saveDeals(dealsObj);
                        dealsList = Object.values(dealsObj);
                        updatePillStats();
                        renderGrid();
                        showToast(`✅ Successfully imported ${importedCount} deals! Total: ${dealsList.length}`, true, 4000);
                    } catch (err) {
                        alert('Error parsing file: ' + err.message + '\nPlease ensure it is a valid Home Depot deals JSON or downloaded HTML report.');
                    }
                };
                reader.readAsText(file);
            });
        }

        renderGrid();
    }

    // Download helper
    function downloadBlob(content, filename, contentType) {
        const blob = new Blob([content], { type: contentType });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }

    // Standalone Interactive HTML generator with Chunked Infinite Scroll, In-Store Clearance & Hide/Unhide
    function generateStandaloneDashboardHTML(deals) {
        const jsonSafe = JSON.stringify(deals).replace(/<\/script>/g, '<\\/script>');
        return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Home Depot Deals Catalog - ${new Date().toLocaleDateString()}</title>
    <style>
        :root {
            --bg-main: #0f1015;
            --bg-card: #1a1c23;
            --border-color: #2a2d39;
            --accent: #f96302;
            --text-main: #f0f2f5;
            --text-muted: #8e95a5;
            --green: #2ecc71;
            --gold: #f1c40f;
            --yellow: #ffd600;
        }
        * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; }
        body { background: var(--bg-main); color: var(--text-main); min-height: 100vh; display: flex; flex-direction: column; }
        header { background: #14161d; border-bottom: 1px solid var(--border-color); padding: 18px 28px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 15px; }
        .logo-group { display: flex; align-items: center; gap: 12px; }
        .logo-icon { background: var(--accent); color: white; width: 40px; height: 40px; border-radius: 8px; display: flex; align-items: center; justify-content: center; font-size: 22px; font-weight: bold; }
        h1 { font-size: 20px; font-weight: 700; }
        .stats-badge { font-size: 13px; color: var(--text-muted); }
        .controls { background: #161820; padding: 14px 28px; border-bottom: 1px solid var(--border-color); display: flex; flex-wrap: wrap; gap: 14px; align-items: center; }
        input[type="text"], select { background: var(--bg-card); border: 1px solid var(--border-color); color: var(--text-main); padding: 8px 12px; border-radius: 6px; font-size: 13px; outline: none; }
        input[type="text"] { width: 240px; }
        input[type="text"]:focus, select:focus { border-color: var(--accent); }
        .slider-box { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--text-muted); }
        .btn-toggle-hidden { background: var(--bg-card); border: 1px solid var(--border-color); color: var(--gold); padding: 7px 12px; border-radius: 6px; font-size: 13px; font-weight: bold; cursor: pointer; }
        .btn-toggle-hidden.active { background: var(--accent); color: #fff; }
        .btn-unhide-all { background: var(--bg-card); border: 1px solid var(--border-color); color: var(--green); padding: 7px 12px; border-radius: 6px; font-size: 13px; cursor: pointer; display: none; }
        .grid-container { flex: 1; padding: 24px 28px; display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 20px; align-content: start; }
        .card { background: var(--bg-card); border: 1px solid var(--border-color); border-radius: 10px; overflow: hidden; display: flex; flex-direction: column; position: relative; transition: transform 0.2s, box-shadow 0.2s, opacity 0.2s; }
        .card:hover { transform: translateY(-3px); box-shadow: 0 8px 24px rgba(0,0,0,0.4); border-color: #3d4254; }
        .card.is-clearance { border-color: var(--yellow); }
        .card.is-hidden { opacity: 0.55; border-color: #553333; }
        .badge { position: absolute; top: 10px; left: 10px; background: var(--accent); color: white; padding: 4px 8px; border-radius: 5px; font-size: 12px; font-weight: bold; z-index: 2; box-shadow: 0 2px 6px rgba(0,0,0,0.3); }
        .badge.clearance-badge { background: var(--yellow); color: #111; }
        .badge.hidden-badge { background: #555; color: #fff; }
        .card-hide-btn { position: absolute; top: 10px; right: 10px; background: rgba(0,0,0,0.7); border: 1px solid #555; color: var(--gold); border-radius: 5px; padding: 3px 8px; font-size: 12px; font-weight: bold; cursor: pointer; z-index: 2; }
        .card-hide-btn.is-hidden-btn { color: var(--green); }
        .card-img-wrap { background: #fff; height: 200px; display: flex; align-items: center; justify-content: center; padding: 12px; }
        .card-img-wrap img { max-height: 100%; max-width: 100%; object-fit: contain; }
        .card-body { padding: 14px; flex: 1; display: flex; flex-direction: column; }
        .brand-model { font-size: 11px; text-transform: uppercase; color: var(--accent); font-weight: bold; letter-spacing: 0.5px; }
        .title { color: var(--text-main); text-decoration: none; font-size: 14px; font-weight: 600; margin: 6px 0; line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
        .title:hover { color: var(--accent); }
        .dept { font-size: 11px; color: var(--text-muted); margin-bottom: 6px; }
        .stock-badge { font-size: 11px; color: var(--yellow); background: rgba(255,214,0,0.1); border: 1px solid rgba(255,214,0,0.3); border-radius: 4px; padding: 4px 6px; margin-bottom: 8px; line-height: 1.2; }
        .price-row { margin-top: auto; padding-top: 10px; border-top: 1px solid var(--border-color); display: flex; justify-content: space-between; align-items: baseline; }
        .price-now { font-size: 20px; font-weight: 800; color: var(--green); }
        .price-clearance { color: var(--yellow); }
        .price-was { font-size: 13px; color: var(--text-muted); text-decoration: line-through; margin-left: 6px; }
        .rating-box { font-size: 12px; color: var(--gold); }
        .btn-view { margin-top: 12px; display: block; text-align: center; background: #282b36; color: var(--text-main); text-decoration: none; padding: 8px 0; border-radius: 6px; font-size: 13px; font-weight: 600; transition: background 0.2s; }
        .btn-view:hover { background: var(--accent); color: #fff; }
        .count-info { margin-left: auto; font-size: 13px; color: var(--text-muted); }
    </style>
</head>
<body>
    <header>
        <div class="logo-group">
            <div class="logo-icon">H</div>
            <div>
                <h1>Home Depot Discounts Catalog</h1>
                <div class="stats-badge" id="statsTotal">Loading deals...</div>
            </div>
        </div>
    </header>

    <div class="controls">
        <input type="text" id="searchInput" placeholder="🔍 Search brand, title, model...">
        <select id="typeFilter">
            <option value="ALL">All Deal Types</option>
            <option value="ONLINE">🔥 Online Discounts</option>
            <option value="INSTORE">🟡 In-Store Clearance</option>
        </select>
        <select id="deptFilter">
            <option value="ALL">All Departments</option>
        </select>
        <div class="slider-box">
            <label>Min %:</label>
            <input type="range" id="minDiscSlider" min="0" max="80" step="5" value="0">
            <span id="minDiscLabel" style="color: var(--accent); font-weight: bold;">0%</span>
        </div>
        <select id="sortFilter">
            <option value="discount_desc">Highest Discount %</option>
            <option value="saved_desc">Highest $ Saved</option>
            <option value="price_asc">Price: Low to High</option>
            <option value="price_desc">Price: High to Low</option>
            <option value="rating_desc">Highest Rated</option>
            <option value="date_desc">Newest Added</option>
        </select>
        <button id="toggleHiddenBtn" class="btn-toggle-hidden">👁️ Show Hidden (0)</button>
        <button id="unhideAllBtn" class="btn-unhide-all">↩️ Unhide All</button>
        <div class="count-info" id="countInfo"></div>
    </div>

    <div class="grid-container" id="grid"></div>

    <script>
        const DEALS = ${jsonSafe};
        const HIDDEN_KEY = 'thd_report_hidden_ids';

        let hiddenIds = new Set(JSON.parse(localStorage.getItem(HIDDEN_KEY) || '[]'));
        DEALS.forEach(d => { if (d.isDismissed) hiddenIds.add(d.id); });

        function saveHiddenIds() {
            localStorage.setItem(HIDDEN_KEY, JSON.stringify([...hiddenIds]));
        }

        let showHidden = false;
        let currentList = [];
        let renderedCount = 0;
        const CHUNK = 36;

        const grid = document.getElementById('grid');
        const searchInput = document.getElementById('searchInput');
        const typeFilter = document.getElementById('typeFilter');
        const deptFilter = document.getElementById('deptFilter');
        const minDiscSlider = document.getElementById('minDiscSlider');
        const minDiscLabel = document.getElementById('minDiscLabel');
        const sortFilter = document.getElementById('sortFilter');
        const toggleHiddenBtn = document.getElementById('toggleHiddenBtn');
        const unhideAllBtn = document.getElementById('unhideAllBtn');
        const countInfo = document.getElementById('countInfo');
        const statsTotal = document.getElementById('statsTotal');

        statsTotal.innerText = 'Total Deals Collected: ' + DEALS.length;

        const depts = [...new Set(DEALS.map(d => d.department || 'General'))].sort();
        depts.forEach(d => {
            const opt = document.createElement('option');
            opt.value = d;
            opt.innerText = d;
            deptFilter.appendChild(opt);
        });

        function updateHiddenButton() {
            const count = hiddenIds.size;
            toggleHiddenBtn.innerText = showHidden ? '👁️ Viewing All (' + count + ' hidden)' : '👁️ Show Hidden (' + count + ')';
            toggleHiddenBtn.className = 'btn-toggle-hidden' + (showHidden ? ' active' : '');
            unhideAllBtn.style.display = count > 0 ? 'inline-block' : 'none';
        }

        function createCard(item) {
            const isHidden = hiddenIds.has(item.id);
            const isClearance = !!item.isInStoreClearance;
            const discPct = item.discountPercent || 0;
            const savedAmt = (item.savedAmount || 0).toFixed(2);
            const currPrice = (item.currentPrice || 0).toFixed(2);
            const origPrice = (item.originalPrice || 0).toFixed(2);

            let ribbonText = '';
            let badgeClass = '';

            if (isClearance) {
                badgeClass = 'clearance-badge';
                ribbonText = '🟡 IN-STORE CLEARANCE' + (isHidden ? ' • HIDDEN' : '');
            } else {
                ribbonText = '-' + discPct + '% (Save $' + savedAmt + ')' + (isHidden ? ' • HIDDEN' : '');
            }

            if (isHidden) {
                badgeClass = 'hidden-badge';
            }

            return \`
                <div class="card \${isClearance ? 'is-clearance' : ''} \${isHidden ? 'is-hidden' : ''}">
                    <div class="badge \${badgeClass}">\${ribbonText}</div>
                    <button class="card-hide-btn \${isHidden ? 'is-hidden-btn' : ''}" data-id="\${item.id}">\${isHidden ? '↩️ Unhide' : '👁️ Hide'}</button>
                    <div class="card-img-wrap">
                        <img src="\${item.image || 'https://via.placeholder.com/300?text=No+Image'}" alt="\${item.title}">
                    </div>
                    <div class="card-body">
                        <div class="brand-model">\${item.brand || 'Home Depot'} \${item.model ? '• ' + item.model : ''}</div>
                        <a href="\${item.url}" target="_blank" class="title" title="\${item.title}">\${item.title}</a>
                        <div class="dept">📁 \${item.department || 'General'}</div>
                        \${item.storeStock ? '<div class="stock-badge">📍 ' + item.storeStock + '</div>' : ''}
                        <div class="price-row">
                            <div>
                                <span class="price-now \${isClearance ? 'price-clearance' : ''}">$\${currPrice}</span>
                                \${item.originalPrice > 0 ? '<span class="price-was">$' + origPrice + '</span>' : ''}
                                \${isClearance ? '<div style="font-size:10px; color:var(--yellow); font-weight:bold;">In-Store Markdown</div>' : ''}
                            </div>
                            \${item.rating > 0 ? '<div class="rating-box">⭐ ' + item.rating + ' (' + item.reviews + ')</div>' : ''}
                        </div>
                        <a href="\${item.url}" target="_blank" class="btn-view">View on Home Depot ↗</a>
                    </div>
                </div>
            \`;
        }

        function appendChunk() {
            if (renderedCount >= currentList.length) return;
            const batch = currentList.slice(renderedCount, renderedCount + CHUNK);
            if (batch.length === 0) return;

            const html = batch.map(createCard).join('');
            grid.insertAdjacentHTML('beforeend', html);

            renderedCount += batch.length;
            countInfo.innerText = 'Showing ' + renderedCount + ' of ' + currentList.length + ' items (Total in DB: ' + DEALS.length + ')';

            grid.querySelectorAll('.card-hide-btn').forEach(btn => {
                btn.onclick = () => {
                    const id = btn.getAttribute('data-id');
                    if (hiddenIds.has(id)) hiddenIds.delete(id);
                    else hiddenIds.add(id);
                    saveHiddenIds();
                    render();
                };
            });
        }

        function render() {
            updateHiddenButton();
            const q = searchInput.value.toLowerCase().trim();
            const type = typeFilter.value;
            const dept = deptFilter.value;
            const minD = parseInt(minDiscSlider.value, 10);
            const sortM = sortFilter.value;

            currentList = DEALS.filter(item => {
                const isHidden = hiddenIds.has(item.id);
                if (!showHidden && isHidden) return false;

                if (type === 'INSTORE' && !item.isInStoreClearance) return false;
                if (type === 'ONLINE' && item.isInStoreClearance) return false;

                if (minD > 0) {
                    if (item.isInStoreClearance && (item.discountPercent || 0) === 0) {
                        // Keep clearance
                    } else if ((item.discountPercent || 0) < minD) {
                        return false;
                    }
                }

                if (dept !== 'ALL' && item.department !== dept) return false;
                if (q) {
                    const matchTitle = (item.title || '').toLowerCase().includes(q);
                    const matchBrand = (item.brand || '').toLowerCase().includes(q);
                    const matchModel = (item.model || '').toLowerCase().includes(q);
                    if (!matchTitle && !matchBrand && !matchModel) return false;
                }
                return true;
            });

            currentList.sort((a, b) => {
                if (sortM === 'discount_desc') return (b.discountPercent || 0) - (a.discountPercent || 0);
                if (sortM === 'saved_desc') return (b.savedAmount || 0) - (a.savedAmount || 0);
                if (sortM === 'price_asc') return (a.currentPrice || 0) - (b.currentPrice || 0);
                if (sortM === 'price_desc') return (b.currentPrice || 0) - (a.currentPrice || 0);
                if (sortM === 'rating_desc') return (b.rating || 0) - (a.rating || 0);
                if (sortM === 'date_desc') return new Date(b.collectedAt || 0) - new Date(a.collectedAt || 0);
                return 0;
            });

            grid.innerHTML = '';
            renderedCount = 0;

            if (currentList.length === 0) {
                grid.innerHTML = '<div style="grid-column: 1/-1; text-align: center; padding: 80px; color: #777;"><h3>No matching deals found</h3></div>';
                countInfo.innerText = 'Showing 0 items';
                return;
            }

            appendChunk();
        }

        window.addEventListener('scroll', () => {
            if (window.innerHeight + window.scrollY >= document.body.offsetHeight - 400) {
                appendChunk();
            }
        });

        searchInput.addEventListener('input', render);
        typeFilter.addEventListener('change', render);
        deptFilter.addEventListener('change', render);
        minDiscSlider.addEventListener('input', e => {
            minDiscLabel.innerText = e.target.value + '%';
            render();
        });
        sortFilter.addEventListener('change', render);

        toggleHiddenBtn.addEventListener('click', () => {
            showHidden = !showHidden;
            render();
        });

        unhideAllBtn.addEventListener('click', () => {
            if (confirm('Unhide and restore all deals in the report?')) {
                hiddenIds.clear();
                saveHiddenIds();
                render();
            }
        });

        render();
    </script>
</body>
</html>`;
    }

    // Register Tampermonkey Menu Commands
    if (typeof GM_registerMenuCommand !== 'undefined') {
        GM_registerMenuCommand('📊 Open Deals Dashboard', openDashboardModal);
        GM_registerMenuCommand('🚀 Start Auto-Scan All Pages', startAutoScan);
        GM_registerMenuCommand('⏹️ Stop Auto-Scan', stopAutoScan);
        GM_registerMenuCommand('⚡ Toggle Hide Non-Discounts', () => {
            settings.hideNonDiscounts = !settings.hideNonDiscounts;
            saveSettings();
            processPods();
        });
    }

    // MutationObserver to detect dynamically loaded products
    let scanTimeout = null;
    const observer = new MutationObserver(() => {
        if (scanTimeout) clearTimeout(scanTimeout);
        scanTimeout = setTimeout(() => {
            processPods();
        }, 300);
    });

    // Detect URL changes for Next.js SPA transitions
    let lastUrl = window.location.href;
    setInterval(() => {
        if (window.location.href !== lastUrl) {
            lastUrl = window.location.href;
            processPods();
            const state = getAutoScanState();
            if (state && state.active) {
                updateAutoScanButton(true, state.pageCount || 1);
                scheduleNextPageStep();
            }
        }
    }, 600);

    // Start script
    function init() {
        createPill();
        processPods();
        observer.observe(document.body, { childList: true, subtree: true });

        const state = getAutoScanState();
        if (state && state.active) {
            updateAutoScanButton(true, state.pageCount || 1);
            showToast(`🔄 Auto-Scanning Page ${state.pageCount || 1}...`, true, 2500);
            scheduleNextPageStep();
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
