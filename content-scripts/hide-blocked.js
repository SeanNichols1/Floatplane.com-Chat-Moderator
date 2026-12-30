// Scripts to hide messaged from users. 

(async function () {
  // Helper to fetch block list from extension storage
  async function getBlockList() {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      return new Promise((resolve) => {
        chrome.storage.local.get(["block_list"], (res) => {
          resolve(res.block_list || []);
        });
      });
    }
    return [];
  }

  // Helper to fetch staff filter flag from extension storage (boolean)
  async function getStaffFilter() {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      return new Promise((resolve) => {
        chrome.storage.local.get(["staff_filter_on"], (res) => {
          // If key missing, default to false
          resolve(Boolean(res.staff_filter_on));
        });
      });
    }
    return false;
  }

  // Normalize for comparisons. The chat writes a mention as "@Name", so people copy it into the block list like that.
  function normalizeName(name) {
    return (name || "").trim().replace(/^@/, "").toLowerCase();
  }

  // Find username element inside a chat message node. Use flexible selector:
  // look for descendant elements whose class contains "chatUsername" (as observed on Floatplane)
  function findUsernameElement(messageNode) {
    return messageNode.querySelector('[class*="chatUsername"]') || null;
  }

  // The element around the messages can match the message selector too. It is not a message:
  // hiding it would hide everybody.
  function isMessageList(node) {
    return [...node.querySelectorAll('[class*="chatMessage"]')].some(findUsernameElement);
  }

  // Determine whether a message node is from staff/moderator
  function isStaffMessage(messageNode) {
    if (!messageNode) return false;
    // observed markup uses a badge element with title="Channel Moderator"
    if (messageNode.querySelector('[title="Channel Moderator"]')) return true;
    // or classes like "userBadge" or "badge-moderator"
    if (messageNode.querySelector('[class*="userBadge"], [class*="badge-moderator"], [class*="_userBadge"]')) return true;
    return false;
  }

  // Hide a message element
  function hideMessage(messageNode) {
    if (!messageNode) return;
    messageNode.style.display = "none";
    messageNode.setAttribute("data-blocked-by-extension", "1");
  }

  // Unhide (if previously hidden by extension)
  function unhideMessage(messageNode) {
    if (!messageNode) return;
    if (messageNode.getAttribute("data-blocked-by-extension") === "1") {
      messageNode.style.display = "";
      messageNode.removeAttribute("data-blocked-by-extension");
    }
  }

  // Check a single message node and hide/show depending on blockListSet and staffFilter flag
  function checkAndApplyToMessage(messageNode, blockListSet, staffFilterOn) {
    if (isMessageList(messageNode)) {
      unhideMessage(messageNode);
      return;
    }
    const userEl = findUsernameElement(messageNode);
    if (!userEl) return;
    const username = normalizeName(userEl.textContent || userEl.innerText || "");
    if (!username) return;

    const staff = isStaffMessage(messageNode);

    if (staffFilterOn) {
      // When staff-only mode is on: show only staff messages
      if (staff) {
        unhideMessage(messageNode);
      } else {
        hideMessage(messageNode);
      }
      return;
    }

    // Normal mode: hide messages whose username is in block list
    if (blockListSet.has(username)) hideMessage(messageNode);
    else unhideMessage(messageNode);
  }

  // Scan existing messages under the live-chat-wrapper and apply blocking/staff-filtering
  function scanExistingMessages(blockListSet, staffFilterOn) {
    const liveWrapper = document.querySelector(".live-chat-wrapper");
    if (!liveWrapper) return;
    // message container nodes observed on the page have a class containing "chatMessage" (observed markup).
    const messageNodes = liveWrapper.querySelectorAll('[class*="chatMessage"], [class*="_chatMessage"]');
    messageNodes.forEach((msg) => checkAndApplyToMessage(msg, blockListSet, staffFilterOn));
  }

  // Staff-only mode with nobody from staff in the chat would just look broken, so say why it is empty.
  // Done with an attribute and CSS: the page's own code manages the elements in the chat.
  const NOTE_ATTRIBUTE = "data-no-staff-messages";
  const noteStyle = document.createElement("style");
  noteStyle.textContent = `.live-chat-wrapper[${NOTE_ATTRIBUTE}] [class*="chatMessageList"] > .chat-message-list::before {
    content: "Staff messages only is on. No staff messages yet.";
    display: block; padding: 12px; text-align: center; color: #363a40;
  }
  .live-chat-wrapper.theme-dark[${NOTE_ATTRIBUTE}] [class*="chatMessageList"] > .chat-message-list::before { color: #ccc; }`;
  document.documentElement.appendChild(noteStyle);

  function updateNoStaffNote(liveWrapper, staffFilterOn) {
    const messageNodes = [...liveWrapper.querySelectorAll('[class*="chatMessage"]')];
    if (staffFilterOn && !messageNodes.some(isStaffMessage)) liveWrapper.setAttribute(NOTE_ATTRIBUTE, "1");
    else liveWrapper.removeAttribute(NOTE_ATTRIBUTE);
  }

  // Helper: detect visibility of an element
  function isVisible(el) {
    if (!el) return false;
    // offsetParent is null if display:none or not in render tree
    if (el.offsetParent === null) return false;
    const rects = el.getClientRects();
    return rects && rects.length > 0;
  }

  // Attempt to click the "Scroll to bottom" control if visible, otherwise scroll the wrapper to bottom.
  // The site uses an obfuscated class name like "_scrollButton_daabh_17". Use a substring selector.
  function clickScrollButtonIfVisible() {
    try {
      const scrollBtn = document.querySelector('[class*="_scrollButton"]') || document.querySelector('[class*="scrollButton"]') || null;
      const liveWrapper = document.querySelector(".live-chat-wrapper");
      if (scrollBtn && isVisible(scrollBtn)) {
        // prefer dispatching a user-like event
        scrollBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        return true;
      }
      // fallback: scroll the live wrapper to bottom
      if (liveWrapper) {
        // prefer smooth scroll when supported
        try {
          liveWrapper.scrollTo({ top: liveWrapper.scrollHeight, behavior: 'smooth' });
        } catch (e) {
          liveWrapper.scrollTop = liveWrapper.scrollHeight;
        }
        return true;
      }
    } catch (e) {
      // ignore errors - best-effort only
    }
    return false;
  }

  // Hiding a message makes the chat shorter, which moves its scroll position up a bit. Floatplane can take that
  // for the user scrolling up: it stops following the chat and shows its "Scroll to bottom" button.
  // So when that button comes up and the user did not scroll, press it.
  let lastUserScroll = -Infinity;
  let pointerHeld = false; // dragging the scroll bar
  const inChat = (e) => e.target instanceof Element && e.target.closest(".live-chat-wrapper");
  const noteUserScroll = (e) => { if (inChat(e)) lastUserScroll = Date.now(); };
  const onUserInput = (type, fn) => document.addEventListener(type, fn, { capture: true, passive: true });
  onUserInput("wheel", (e) => { if (e.deltaY < 0) noteUserScroll(e); });
  onUserInput("touchmove", noteUserScroll);
  onUserInput("keydown", (e) => {
    if (["PageUp", "ArrowUp", "Home", " "].includes(e.key) && !e.target.closest?.("input, textarea")) noteUserScroll(e);
  });
  // a press also counts by itself: opening the moderator buttons of a message pauses the chat on purpose
  onUserInput("pointerdown", (e) => { noteUserScroll(e); pointerHeld = Boolean(inChat(e)); });
  onUserInput("pointerup", () => { pointerHeld = false; });
  onUserInput("pointermove", (e) => { if (!e.buttons) pointerHeld = false; }); // the scroll bar sends no pointerup

  function keepFollowing(liveWrapper) {
    new MutationObserver((mutations) => {
      const stopped = mutations.some(({ target }) =>
        target.matches('[class*="scrollButton"]') && !target.matches('[class*="buttonHidden"]'));
      if (stopped && !pointerHeld && Date.now() - lastUserScroll > 1000) clickScrollButtonIfVisible();
    }).observe(liveWrapper, { subtree: true, attributes: true, attributeFilter: ["class"] });
  }

  // Setup mutation observer to catch newly added messages
  function observeNewMessages(blockListSet, staffFilterOn) {
    const liveWrapper = document.querySelector(".live-chat-wrapper");
    if (!liveWrapper) return null;
    updateNoStaffNote(liveWrapper, staffFilterOn);

    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        // handle added nodes
        if (m.addedNodes && m.addedNodes.length) {
          m.addedNodes.forEach((node) => {
            if (!(node instanceof HTMLElement)) return;
            // If a message node itself is added
            if (node.matches && node.matches('[class*="chatMessage"], [class*="_chatMessage"]')) {
              checkAndApplyToMessage(node, blockListSet, staffFilterOn);
            }
            // Or if a subtree includes message nodes
            const nested = node.querySelectorAll ? node.querySelectorAll('[class*="chatMessage"], [class*="_chatMessage"]') : [];
            nested.forEach(n => checkAndApplyToMessage(n, blockListSet, staffFilterOn));
          });
        }
        // check the row around the change again: the site may re-use a row for another person
        let el = m.type === "characterData" ? m.target.parentElement : m.target;
        for (; el && el !== liveWrapper; el = el.parentElement) {
          if (el.matches('[class*="chatMessage"]')) checkAndApplyToMessage(el, blockListSet, staffFilterOn);
        }
      }
      updateNoStaffNote(liveWrapper, staffFilterOn);
    });
    observer.observe(liveWrapper, { childList: true, subtree: true, characterData: true });
    return observer;
  }

  // Main orchestration: load list, build a Set (lowercased), scan, observe, and watch storage changes
  let currentObserver = null;
  let lastBlockSet = new Set();
  let lastStaffFilter = false;

  async function applyBlockListAndFilter() {
    const [list, staffFlag] = await Promise.all([getBlockList(), getStaffFilter()]);
    const normalizedSet = new Set((list || []).map(normalizeName));
    const newStaffFilter = Boolean(staffFlag);
    lastBlockSet = normalizedSet;
    // If staff filter changed from previous value, try to click/scroll to bottom so the user sees the staff-only view.
    const staffToggled = newStaffFilter !== lastStaffFilter;
    lastStaffFilter = newStaffFilter;

    // initial scan
    scanExistingMessages(normalizedSet, lastStaffFilter);

    // If the staff filter was toggled by the user (on or off), ensure the chat is scrolled to bottom or click the scroll button if visible.
    if (staffToggled) {
      // best-effort; clicking the scroll control should be harmless if not present
      clickScrollButtonIfVisible();
    }

    // reset observer
    if (currentObserver) {
      currentObserver.disconnect();
      currentObserver = null;
    }
    currentObserver = observeNewMessages(normalizedSet, lastStaffFilter);
  }

  // Listen for storage changes to update quickly when popup modifies block_list or staff_filter_on
  if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && (changes.block_list || changes.staff_filter_on)) {
        applyBlockListAndFilter();
      }
    });
  }

  // Keep looking for a .live-chat-wrapper: the page loads it later, and moving to a(nother) stream
  // brings a new one without a page load
  let currentWrapper = null;
  const trySetup = async () => {
    const wrapper = document.querySelector(".live-chat-wrapper");
    if (wrapper === currentWrapper) return;
    currentWrapper = wrapper;
    if (!wrapper) return;
    keepFollowing(wrapper);
    await applyBlockListAndFilter();
  };
  trySetup();
  setInterval(trySetup, 500);
})();