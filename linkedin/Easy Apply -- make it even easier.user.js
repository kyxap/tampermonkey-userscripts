// ==UserScript==
// @name         Easy Apply -> make it even easier
// @version      0.3.2
// @description  Makes "Easy Apply" actually easy (new LinkedIn SDUI dialog): unfollow company, auto next/review/submit, resume pick, logs empty required fields, closes post-apply popups
// @author       kyxap | https://github.com/kyxap
// @match        https://www.linkedin.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=linkedin.com
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    const CLICK_COOLDOWN_MS = 800;
    // Если тип вакансии не определился: 'SWE' / 'SDET' или 'Unknown' (ждать ручного выбора)
    const DEFAULT_JOB_TYPE = 'SWE';

    let lastClickAt = 0;
    let resumeAttempts = 0;

    const jobTitleSelectors = [
        '.job-details-jobs-unified-top-card__job-title',
        '.jobs-unified-top-card__job-title',
        'h1.t-24.t-bold',
        'h1'
    ];

    const log = (m) => console.log('[userscript-easy-apply] ' + m);
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();

    const throttledStart = throttle(start, 500);
    new MutationObserver(throttledStart).observe(document.body, {subtree: true, childList: true});
    setInterval(throttledStart, 1000);


    // ---------- helpers ----------

    function findButton(root, texts) {
        return Array.from(root.querySelectorAll('button')).find(
            (b) => !b.disabled && texts.includes(norm(b.textContent))
        );
    }

    function getStepTitle(dialog) {
        const p = dialog.querySelector('[data-testid="lazy-column"] p');
        return norm(p && p.textContent);
    }

    function classifyTitle(t) {
        if (/\b(sdet|qa|quality assurance|quality engineer|test(ing)? engineer|test automation|automation engineer|developer in test|engineer in test)\b/.test(t)) return 'SDET';
        if (/\b(engineer|developer)\b/.test(t)) return 'SWE';
        return null;
    }

    function getJobType() {
        const dialog = document.querySelector('dialog[open]');
        const candidates = [];
        const push = (txt) => {
            const t = norm(txt);
            if (t && t.length < 150 && !candidates.includes(t)) candidates.push(t);
        };

        for (const sel of jobTitleSelectors) {
            document.querySelectorAll(sel).forEach((el) => {
                if (!dialog || !dialog.contains(el)) push(el.textContent);
            });
        }

        const m = location.search.match(/currentJobId=(\d+)/) || location.pathname.match(/\/jobs\/view\/(\d+)/);
        if (m) {
            document.querySelectorAll(`a[href*="${m[1]}"]`).forEach((a) => {
                if (!dialog || !dialog.contains(a)) push(a.getAttribute('aria-label') || a.textContent);
            });
        }

        push(document.title.split('|')[0]);

        for (const c of candidates) {
            const type = classifyTitle(c);
            if (type) {
                log(`Job title: "${c}" -> ${type}`);
                return type;
            }
        }
        log(`Could not classify job title. Candidates: ${candidates.slice(0, 6).join(' || ') || '(none)'}`);
        return DEFAULT_JOB_TYPE;
    }

    function labelTextFor(el, dialog) {
        if (el.id) {
            const l = dialog.querySelector(`label[for="${el.id}"]`);
            if (l && l.textContent.trim()) return l.textContent.trim();
        }
        if (el.getAttribute('aria-label')) return el.getAttribute('aria-label');
        const wrap = el.closest('label, fieldset');
        return wrap ? wrap.textContent.trim().slice(0, 80) : 'Unknown Field';
    }

    // true, когда все REQUIRED поля заполнены
    function isFormComplete(dialog) {
        const missing = [];
        const seenRadioGroups = new Set();

        dialog.querySelectorAll('input, select, textarea').forEach((el) => {
            const type = (el.type || '').toLowerCase();
            if (['hidden', 'button', 'submit', 'file', 'checkbox'].includes(type)) return;
            if (el.getAttribute('data-testid') === 'typeahead-input' && !el.required) return;

            const required = el.required || el.getAttribute('aria-required') === 'true';
            let empty = false;

            if (type === 'radio') {
                if (seenRadioGroups.has(el.name)) return;
                seenRadioGroups.add(el.name);
                const group = dialog.querySelectorAll(`input[type="radio"][name="${CSS.escape(el.name)}"]`);
                empty = !Array.from(group).some((r) => r.checked);
            } else {
                empty = !el.value || !el.value.trim();
            }

            if (empty) missing.push({name: labelTextFor(el, dialog), required});
        });

        const blocking = missing.filter((m) => m.required);
        missing.forEach((m) => log(`  - ${m.required ? '[REQUIRED]' : '[optional]'} ${m.name}`));
        if (blocking.length === 0) {
            log('All required fields are filled.');
            return true;
        }
        log(`Found ${blocking.length} empty required field(s).`);
        return false;
    }

    // ---------- resume ----------

    function getResumeRadios(dialog) {
        return Array.from(dialog.querySelectorAll('input[type="radio"]'))
            .filter((r) => /\.(pdf|docx?)$/i.test(r.getAttribute('aria-label') || ''));
    }

    function findResumeRadio(radios, jobType) {
        const re = new RegExp(`(^|[^A-Z0-9])${jobType.toUpperCase()}([^A-Z0-9]|$)`);
        // порядок в DOM = от новых к старым, берём первый
        return radios.find((r) => re.test((r.getAttribute('aria-label') || '').toUpperCase()));
    }

    function selectResumeRadio(radio, attempt) {
        if (attempt === 1) {
            let n = radio.parentElement;
            while (n && !n.querySelector('[role="button"]')) n = n.parentElement;
            const cardBtn = n && n.querySelector('[role="button"]');
            if (cardBtn) {
                clickElement(cardBtn);
                return;
            }
        }
        clickElement(radio);
        const label = radio.id && document.querySelector(`label[for="${radio.id}"]`);
        if (!radio.checked && label) clickElement(label);
    }

    let lastNavStep = '', lastNavAt = 0;

    function clickNav(btn, step) {
        const now = Date.now();
        if (step === lastNavStep && now - lastNavAt < 4000) {
            log(`Already clicked on "${step}", waiting for the step to change...`);
            return;
        }
        if (click(btn)) {
            lastNavStep = step;
            lastNavAt = now;
        }
    }

    function click(el) {
        const now = Date.now();
        const wait = CLICK_COOLDOWN_MS - (now - lastClickAt);
        if (wait > 0) {
            // клик попал в кулдаун: повторим проход, когда он закончится
            setTimeout(throttledStart, wait + 50);
            return false;
        }
        lastClickAt = now;
        clickElement(el);
        return true;
    }

    // ---------- main ----------

// Окна LinkedIn внутри #interop-outlet (кнопки лежат в его shadow root)
    function handleLegacyModals() {
        const outlet = document.querySelector('#interop-outlet');
        const root = outlet && (outlet.shadowRoot || outlet);
        if (!root) return false;

        const buttons = Array.from(root.querySelectorAll('button')).filter((b) => !b.disabled);
        if (!buttons.length) return false;

        const label = (b) => norm(b.textContent) || norm(b.getAttribute('aria-label'));
        const byText = (re) => buttons.find((b) => re.test(label(b)));
        const isSent = /application was sent|application sent/.test(norm(root.textContent));

        const notNow = byText(/^not now$/);
        if (notNow) { log('interop-outlet -> Not now'); click(notNow); return true; }

        const done = byText(/^done$/);
        if (done) { log('interop-outlet -> Done'); click(done); return true; }

        if (isSent) {
            const dismiss = byText(/^(dismiss|close)$/);
            if (dismiss) { log('interop-outlet (sent) -> Dismiss'); click(dismiss); return true; }
            log('interop-outlet: sent modal, no known button. Buttons: ' + buttons.map(label).join(', '));
        }
        return false;
    }

    function start() {
        if (handleLegacyModals()) return;

        const dialogs = Array.from(document.querySelectorAll('dialog[open]'));
        if (!dialogs.length) {
            resumeAttempts = 0;
            return;
        }

        for (const dialog of dialogs) {
            const header = norm((dialog.querySelector('h2') || {}).textContent);

            // 0. Safety reminder
            if (header.includes('job search safety reminder')) {
                const btn = findButton(dialog, ['continue applying']);
                if (btn) {
                    log('Safety reminder -> Continue applying');
                    click(btn);
                    return;
                }
            }

            // Post-apply popups
            const notNow = findButton(dialog, ['not now']);
            const done = findButton(dialog, ['done']);
            const text = norm(dialog.textContent);
            if (notNow) {
                log('Post-apply popup -> Not now');
                click(notNow);
                return;
            }
            if (done) {
                log('Post-apply popup -> Done');
                click(done);
                return;
            }
            if (text.includes('application was sent') || text.includes('application sent')) {
                const close = dialog.querySelector('button[aria-label="Dismiss"]');
                if (close) {
                    log('Application sent -> Dismiss');
                    click(close);
                    return;
                }
            }

            if (!header.startsWith('apply to')) continue;

            const step = getStepTitle(dialog);
            log(`Easy Apply step: "${step}"`);

            if (text.includes('already applied')) {
                const close = dialog.querySelector('button[aria-label="Dismiss"]');
                if (close) {
                    log('Already applied -> Dismiss');
                    click(close);
                    return;
                }
            }

            if (dialog.querySelector('[aria-invalid="true"]')) {
                log('Invalid field(s) detected, standing by for manual input.');
                return;
            }

            const submitBtn = findButton(dialog, ['submit application', 'submit']);
            const reviewBtn = findButton(dialog, ['review']);
            const nextBtn = findButton(dialog, ['next', 'continue']);

            // 1. Contact info
            if (step.includes('contact info') && nextBtn) {
                log('Contact info -> Next');
                click(nextBtn);
                return;
            }

            // 2. Resume
            if (step.includes('resume')) {
                const jobType = getJobType();
                const radios = getResumeRadios(dialog);
                const proceed = reviewBtn || nextBtn;   // на этом шаге кнопка "Review"
                log(`Resume step. Job type: ${jobType}, options: ${radios.length}`);

                if (jobType === 'Unknown') {
                    if (radios.some((r) => r.checked) && proceed) {
                        log('Unknown job type, using preselected resume -> proceed');
                        click(proceed);
                    } else {
                        log('Unknown job type. Standing by for manual resume selection.');
                    }
                    return;
                }

                const target = findResumeRadio(radios, jobType);
                if (!target) {
                    log(`No resume containing "${jobType}" found. Standing by.`);
                    return;
                }

                if (target.checked) {
                    resumeAttempts = 0;
                    if (proceed) {
                        log(`${target.getAttribute('aria-label')} selected -> proceed`);
                        click(proceed);
                    }
                    return;
                }

                if (resumeAttempts >= 3) {
                    log('Could not select resume automatically. Standing by.');
                    return;
                }
                resumeAttempts++;
                log(`Selecting resume: ${target.getAttribute('aria-label')} (attempt ${resumeAttempts})`);
                selectResumeRadio(target, resumeAttempts);
                setTimeout(throttledStart, 500);
                return;
            }

            // 3. Final review: unfollow company, then submit
            if (submitBtn) {
                const follow = Array.from(dialog.querySelectorAll('input[type="checkbox"]')).find((cb) =>
                    norm(labelTextFor(cb, dialog)).includes('follow')
                );
                if (follow && follow.checked) {
                    log('Unchecking "follow company"...');
                    uncheckFollowCompany(follow, dialog);
                    setTimeout(throttledStart, 400);
                    return;
                }
                log('Submitting application...');
                click(submitBtn);
                return;
            }

            // 4. Questions / work auth / etc.
            const btn = reviewBtn || nextBtn;
            if (btn) {
                if (isFormComplete(dialog)) {
                    log(`Form complete -> ${reviewBtn ? 'Review' : 'Next'}`);
                    click(btn);
                } else {
                    log(`Standing by for manual input on "${step}".`);
                }
                return;
            }
        }
    }

    function clickElement(element) {
        if (!element) return;
        const o = {bubbles: true, cancelable: true, view: window};
        element.dispatchEvent(new PointerEvent('pointerdown', o));
        element.dispatchEvent(new MouseEvent('mousedown', o));
        element.dispatchEvent(new PointerEvent('pointerup', o));
        element.dispatchEvent(new MouseEvent('mouseup', o));
        element.click();
    }

    function uncheckFollowCompany(checkbox, dialog) {
        if (!checkbox || !checkbox.checked) return;
        const label = (checkbox.id && dialog.querySelector(`label[for="${checkbox.id}"]`)) || checkbox.closest('label');
        if (label) label.click();
        if (checkbox.checked) checkbox.click();
        if (checkbox.checked) {
            checkbox.checked = false;
            checkbox.dispatchEvent(new Event('change', {bubbles: true}));
            checkbox.dispatchEvent(new Event('input', {bubbles: true}));
        }
    }

    function throttle(func, limit) {
        let lastFunc, lastRan;
        return function () {
            const ctx = this, args = arguments;
            if (!lastRan) {
                func.apply(ctx, args);
                lastRan = Date.now();
            } else {
                clearTimeout(lastFunc);
                const remaining = limit - (Date.now() - lastRan);
                if (remaining <= 0) {
                    func.apply(ctx, args);
                    lastRan = Date.now();
                } else {
                    lastFunc = setTimeout(() => {
                        func.apply(ctx, args);
                        lastRan = Date.now();
                    }, remaining);
                }
            }
        };
    }
})();