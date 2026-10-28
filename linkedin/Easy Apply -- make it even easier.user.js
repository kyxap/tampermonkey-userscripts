// ==UserScript==
// @name         Easy Apply -> make it even easier
// @version      0.2.1
// @description  Makes "Easy Apply" actually easy: 1) auto uncheck company to follow 2) closes pop after submit 3) auto click next on contact info 4) auto select SWE/SDET resume 5) logs empty fields on questions 6) auto submit 7) close post-apply popups 8) handle safety reminders 9) handle work auth and other steps
// @author       kyxap | https://github.com/kyxap
// @match        https://www.linkedin.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=linkedin.com
// @updateURL    https://github.com/kyxap/tampermonkey-userscripts/raw/main/linkedin/Easy%20Apply%20--%20make%20it%20even%20easier.user.js
// @downloadURL  https://github.com/kyxap/tampermonkey-userscripts/raw/main/linkedin/Easy%20Apply%20--%20make%20it%20even%20easier.user.js
// @supportURL   https://github.com/kyxap/tampermonkey-userscripts/issues
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    const followCompanySelector = 'input#follow-company-checkbox, input[id*="follow-company"]';
    const doneButtonOnPopUpSelector = 'div[data-test-modal][role="dialog"] > .artdeco-modal__actionbar .artdeco-button .artdeco-button__text'
    const xButtonOnPopUpSelector = 'button[data-test-modal-close-btn]';
    const nextButtonSelector = 'button[data-easy-apply-next-button]';
    const reviewButtonSelector = 'button[data-live-test-easy-apply-review-button]';
    const submitButtonSelector = 'button[data-live-test-easy-apply-submit-button]';
    const continueApplyingButtonSelector = 'button[data-live-test-job-apply-button]';
    const stepHeaderSelector = '.jobs-easy-apply-modal h3';
    
    // Selectors for the "Next best action" / "Application Sent" modal
    const postApplyModalSelector = 'div[data-test-modal][aria-labelledby="post-apply-modal"]';

    const jobTitleSelectors = [
        '.job-details-jobs-unified-top-card__job-title',
        'h1.t-24.t-bold',
        '.jobs-unified-top-card__job-title',
        '.job-card-list__title'
    ];

    // Create a throttled version of the start function to prevent starvation from continuous mutations
    const throttledStart = throttle(start, 500);

    // Create a MutationObserver
    var observer = new MutationObserver(throttledStart);

    // Observe changes in the document
    observer.observe(document.body, { subtree: true, childList: true });

    function getJobType() {
        let title = "";
        for (const selector of jobTitleSelectors) {
            const el = document.querySelector(selector);
            if (el && el.textContent.trim()) {
                title = el.textContent.trim().toLowerCase();
                break;
            }
        }

        if (!title) return "Unknown";

        const sdetKeywords = ["sdet", "qa", "quality assurance", "test engineer", "automation engineer", "developer in test", "engineer in test"];
        const sweKeywords = ["software engineer", "software developer", "full stack", "backend", "frontend", "systems engineer"];

        if (sdetKeywords.some(kw => title.includes(kw))) {
            return "SDET";
        } else if (sweKeywords.some(kw => title.includes(kw))) {
            return "SWE";
        }

        return "Unknown";
    }

    /**
     * Checks for empty required fields.
     * @returns {boolean} True if all fields are filled, false otherwise.
     */
    function isFormComplete() {
        const formElements = document.querySelectorAll('.jobs-easy-apply-modal .fb-dash-form-element');
        let emptyFields = [];

        formElements.forEach(container => {
            const labelEl = container.querySelector('label, legend span[data-test-form-builder-radio-button-form-component__title]');
            const fieldName = labelEl ? labelEl.textContent.trim() : "Unknown Field";

            const radios = container.querySelectorAll('input[type="radio"]');
            if (radios.length > 0) {
                const isChecked = Array.from(radios).some(r => r.checked);
                if (!isChecked) {
                    emptyFields.push({ name: fieldName, type: "Radio" });
                }
                return;
            }

            const textInput = container.querySelector('input[type="text"], textarea');
            if (textInput) {
                if (!textInput.value.trim()) {
                    emptyFields.push({ name: fieldName, type: "Text" });
                }
                return;
            }

            const select = container.querySelector('select');
            if (select) {
                if (select.value === "Select an option" || !select.value) {
                    emptyFields.push({ name: fieldName, type: "Select" });
                }
                return;
            }
        });

        if (emptyFields.length === 0) {
            logHighlighter("All fields are pre-filled! Ready to proceed.");
            return true;
        } else {
            logHighlighter(`Found ${emptyFields.length} empty fields that need input:`);
            emptyFields.forEach(f => {
                logHighlighter(`  - [${f.type}] ${f.name}`);
            });
            return false;
        }
    }

    function start() {
        const modalPresent = document.querySelector('div[data-test-modal], .artdeco-modal');
        const safetyHeader = document.querySelector('h2#header');
        const isSafetyReminder = safetyHeader && safetyHeader.textContent.trim() === "Job search safety reminder";
        
        if (!modalPresent && !isSafetyReminder) {
            return;
        }
        logHighlighter("Easy Apply script is active...");

            // 0. Handle "Job search safety reminder" modal
            const safetyReminderHeader = document.querySelector('h2#header');
            if (safetyReminderHeader && safetyReminderHeader.textContent.trim() === "Job search safety reminder") {
                const continueButton = document.querySelector(continueApplyingButtonSelector);
                if (continueButton) {
                    logHighlighter("Safety reminder detected, clicking 'Continue applying'...");
                    continueButton.click();
                    return;
                }
            }

            const currentStepHeader = document.querySelector(stepHeaderSelector);
            const stepText = currentStepHeader ? currentStepHeader.textContent.trim().toLowerCase() : "";

            // Check for submission errors or application error feedback (scoped inside the modal)
            const errorEl = modalPresent ? modalPresent.querySelector('.artdeco-inline-feedback--error, .artdeco-inline-feedback[role="alert"], [data-test-form-builder-error]') : null;
            if (errorEl) {
                const errorText = errorEl.textContent.trim();
                if (errorText) {
                    logHighlighter(`Form/Submission error detected: "${errorText}"`);
                    if (errorText.toLowerCase().includes("already applied")) {
                        const closeBtn = modalPresent.querySelector(xButtonOnPopUpSelector);
                        if (closeBtn) {
                            logHighlighter("Already applied error, closing modal...");
                            clickElement(closeBtn);
                            return;
                        }
                    }
                    // Stand by so we don't click endlessly on errors
                    return;
                }
            }

            // 1. Contact info step (Auto-click)
            if (stepText.includes("contact info")) {
                const nextButton = document.querySelector(nextButtonSelector);
                if (nextButton) {
                    logHighlighter("Contact info step detected, clicking Next...");
                    clickElement(nextButton);
                    return;
                }
            }

            // 2. Resume step (AUTO-SELECT + AUTO-CLICK)
            if (stepText.includes("resume")) {
                const jobType = getJobType();
                logHighlighter(`Resume step detected ("${stepText}"). We think this is: ${jobType}`);
                
                // Check if a resume is already selected (by user or pre-selected by LinkedIn)
                const selectedResume = document.querySelector('.jobs-document-upload-redesign-card__container--selected');
                if (selectedResume) {
                    logHighlighter("A resume is already selected. Proceeding to next step...");
                    const nextButton = document.querySelector(nextButtonSelector);
                    if (nextButton) {
                        clickElement(nextButton);
                        return;
                    }
                }
                
                if (jobType !== "Unknown") {
                    const resumeContainers = document.querySelectorAll('.jobs-document-upload-redesign-card__container');
                    let targetResume = null;
                    
                    resumeContainers.forEach(container => {
                        const fileNameEl = container.querySelector('.jobs-document-upload-redesign-card__file-name');
                        if (fileNameEl && fileNameEl.textContent.trim().toUpperCase().includes(jobType)) {
                            targetResume = container;
                        }
                    });

                    if (targetResume) {
                        logHighlighter(`Target resume (${jobType}) found! Selecting...`);
                        
                        // Check if already selected
                        if (!targetResume.classList.contains('jobs-document-upload-redesign-card__container--selected')) {
                            clickElement(targetResume);
                        }

                        const nextButton = document.querySelector(nextButtonSelector);
                        if (nextButton) {
                            logHighlighter("Proceeding to next step...");
                            clickElement(nextButton);
                            return;
                        }
                    } else {
                        logHighlighter(`No resume found containing "${jobType}". Standing by for manual selection.`);
                    }
                } else {
                    logHighlighter("Job type is Unknown. Standing by for manual resume selection.");
                }
                
                // Log options for visibility even if we stand by
                const resumes = document.querySelectorAll('.jobs-document-upload-redesign-card__file-name');
                if (resumes.length > 0) {
                    logHighlighter(`Found ${resumes.length} resume options:`);
                    resumes.forEach(r => logHighlighter(`  - ${r.textContent.trim()}`));
                }
                return;
            }

            // 3. Final Review step & Submit (Auto-click)
            const submitButton = document.querySelector(submitButtonSelector);
            if (submitButton) {
                const followCompanyCheckbox = document.querySelector(followCompanySelector);
                if (followCompanyCheckbox && followCompanyCheckbox.checked) {
                    logHighlighter('Follow company checkbox is checked. Unchecking before submission...');
                    uncheckFollowCompany(followCompanyCheckbox);
                    // Do NOT submit yet! Wait for next cycle to ensure the checkbox is actually unchecked
                    setTimeout(() => throttledStart(), 300);
                    return;
                }
                
                logHighlighter("Review step detected (follow company unchecked), clicking Submit Application...");
                clickElement(submitButton);
                return;
            }

            // 4. Intermediate Steps (Questions, Work Auth, etc.)
            const reviewButton = document.querySelector(reviewButtonSelector);
            const nextButton = document.querySelector(nextButtonSelector);
            const btnToClick = reviewButton || nextButton;
            
            if (btnToClick) {
                logHighlighter(`Intermediate step detected ("${stepText}"). Checking fields...`);
                const complete = isFormComplete();
                
                if (complete) {
                    logHighlighter(`Form complete, clicking ${reviewButton ? "Review" : "Next"}...`);
                    clickElement(btnToClick);
                    return;
                } else {
                    logHighlighter(`Standing by for manual input on "${stepText}" step.`);
                    return;
                }
            }

            // 5. Done button / Post-apply NBA / Dialog close handling
            const modals = document.querySelectorAll('div[data-test-modal], .artdeco-modal');
            for (const modal of modals) {
                // Find "Not now" button
                const notNowBtn = Array.from(modal.querySelectorAll('button')).find(btn => btn.textContent.trim().toLowerCase() === "not now");
                if (notNowBtn) {
                    logHighlighter('NBA modal/popup detected, clicking "Not now"...');
                    clickElement(notNowBtn);
                    return;
                }

                // Find "Done" button
                const doneBtn = Array.from(modal.querySelectorAll('button')).find(btn => btn.textContent.trim().toLowerCase() === "done");
                if (doneBtn) {
                    logHighlighter('Done button detected inside modal, clicking Done...');
                    clickElement(doneBtn);
                    return;
                }

                // If application was sent, but only X button is present, click close
                const headerText = modal.textContent.toLowerCase();
                if (headerText.includes("application was sent") || headerText.includes("application sent")) {
                    const closeBtn = modal.querySelector(xButtonOnPopUpSelector);
                    if (closeBtn) {
                        logHighlighter('NBA modal detected, clicking close (X)...');
                        clickElement(closeBtn);
                        return;
                    }
                }
            }
    }
})();

function clickElement(element) {
    if (!element) return;
    
    // Dispatch pointer and mouse events before clicking in case framework requires them
    const eventOptions = { bubbles: true, cancelable: true, view: window };
    element.dispatchEvent(new PointerEvent('pointerdown', eventOptions));
    element.dispatchEvent(new MouseEvent('mousedown', eventOptions));
    element.dispatchEvent(new PointerEvent('pointerup', eventOptions));
    element.dispatchEvent(new MouseEvent('mouseup', eventOptions));
    element.click();
}

function uncheckFollowCompany(checkbox) {
    if (!checkbox || !checkbox.checked) return;

    // 1. Try clicking the associated label first (preferred by LinkedIn UI)
    const label = (checkbox.id ? document.querySelector(`label[for="${checkbox.id}"]`) : null) || checkbox.closest('label');
    if (label) {
        logHighlighter('Clicking label for follow company checkbox...');
        label.click();
    }
    
    // 2. If still checked, click the checkbox directly
    if (checkbox.checked) {
        logHighlighter('Checkbox still checked, clicking input directly...');
        checkbox.click();
    }

    // 3. If still checked, force checked property and dispatch change events
    if (checkbox.checked) {
        logHighlighter('Checkbox still checked, forcing checked=false with events...');
        checkbox.checked = false;
        checkbox.dispatchEvent(new Event('change', { bubbles: true }));
        checkbox.dispatchEvent(new Event('input', { bubbles: true }));
    }
}

function waitForElm(selector) {
    return new Promise((resolve, reject) => {
        // Check if the element is already present
        if (document.querySelector(selector)) {
            return resolve(document.querySelector(selector));
        }

        let timeoutId;

        const observer = new MutationObserver(mutations => {
            // Check if the element is now present
            if (document.querySelector(selector)) {
                observer.disconnect();
                clearTimeout(timeoutId);
                resolve(document.querySelector(selector));
            }
        });

        // Observe changes in the document
        observer.observe(document.body, {
            childList: true,
            subtree: true
        });
    });
}

// Throttle function to limit the frequency of calls without starvation
function throttle(func, limit) {
    let lastFunc;
    let lastRan;
    return function() {
        const context = this;
        const args = arguments;
        if (!lastRan) {
            func.apply(context, args);
            lastRan = Date.now();
        } else {
            clearTimeout(lastFunc);
            const remaining = limit - (Date.now() - lastRan);
            if (remaining <= 0) {
                func.apply(context, args);
                lastRan = Date.now();
            } else {
                lastFunc = setTimeout(function() {
                    func.apply(context, args);
                    lastRan = Date.now();
                }, remaining);
            }
        }
    };
}

function logHighlighter(logToHighlight) {
    const debug = true;
    if (debug) {
        console.log('[userscript-easy-apply] ' + logToHighlight);
    }
}
