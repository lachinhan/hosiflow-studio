// HosiFlow Companion - Google Gemini Web Content Script Adapter
// Tự động hóa đính kèm ảnh tham chiếu, nhập prompt & trích xuất ảnh kết quả từ https://gemini.google.com/app

(() => {
  if (window.__hosiflowGeminiAdapterLoaded) return;
  window.__hosiflowGeminiAdapterLoaded = true;

  console.log('[HosiFlow Gemini Adapter] 🚀 Khởi động Gemini Web Adapter...');

  let currentAbortController = null;

  const delay = (ms, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        },
        { once: true }
      );
    });

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function findComposer() {
    const selectors = [
      'rich-textarea div[contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"]',
      'div[contenteditable="true"][aria-label]',
      'textarea[placeholder]',
      'textarea',
      'div[contenteditable="true"]',
    ];
    for (const sel of selectors) {
      const found = [...document.querySelectorAll(sel)].find(isVisible);
      if (found) return found;
    }
    return null;
  }

  function setComposerText(composer, text) {
    composer.focus();
    if (composer.tagName === 'TEXTAREA' || composer.tagName === 'INPUT') {
      const proto = composer.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(composer, text);
      else composer.value = text;
      composer.dispatchEvent(new Event('input', { bubbles: true }));
      composer.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    try {
      document.execCommand('selectAll', false, null);
      const inserted = document.execCommand('insertText', false, text);
      if (inserted && (composer.innerText || composer.textContent || '').trim().length > 0) {
        return;
      }
    } catch {}
    composer.textContent = text;
    composer.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  }

  function findSendButton(composer) {
    const candidates = [...document.querySelectorAll('button, [role="button"]')].filter(
      (b) => isVisible(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true'
    );

    const isExcluded = (b) => {
      const lbl = `${b.getAttribute('aria-label') || ''} ${b.getAttribute('mattooltip') || ''} ${b.innerText || ''}`;
      return /mic|micro|voice|thoại|neon|thêm|add|upload|\+|mở rộng|expand|thu gọn|collapse|cuộc trò chuyện|nhiệm vụ/i.test(lbl);
    };

    const byLabel = candidates.find((b) => {
      if (isExcluded(b)) return false;
      const iconTxt = b.querySelector('mat-icon, [class*="icon" i]')?.textContent || '';
      const label = `${b.getAttribute('aria-label') || ''} ${b.getAttribute('mattooltip') || ''} ${b.getAttribute('data-tooltip') || ''} ${b.className || ''} ${iconTxt}`;
      return /send|gửi|submit|giao nhiệm vụ|thực hiện|run|arrow_upward/i.test(label);
    });
    if (byLabel) return byLabel;

    // Fallback cho giao diện Gemini Nhiệm vụ (Neon): nút tròn mũi tên tím ở góc DƯỚI BÊN PHẢI nhất
    const box = composer?.closest('form, [class*="input" i], [class*="composer" i], [class*="box" i]') || composer?.parentElement?.parentElement?.parentElement;
    const scope = box || document;
    const boxBtns = [...scope.querySelectorAll('button, [role="button"]')].filter((b) => {
      if (!isVisible(b) || b.disabled || b.getAttribute('aria-disabled') === 'true' || isExcluded(b)) return false;
      const r = b.getBoundingClientRect();
      return r.width >= 28 && r.width <= 68 && r.height >= 28 && r.height <= 68;
    });
    if (boxBtns.length > 0) {
      // Ưu tiên hàng dưới cùng (bottom lớn nhất) và bên phải nhất (right lớn nhất)
      boxBtns.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        if (Math.abs(rb.bottom - ra.bottom) > 16) return rb.bottom - ra.bottom;
        return rb.right - ra.right;
      });
      return boxBtns[0];
    }
    return null;
  }

  function triggerRealClick(el) {
    if (!el) return;
    try { el.focus(); } catch {}
    ['pointerdown', 'mousedown', 'mouseup', 'click'].forEach((evt) => {
      el.dispatchEvent(new MouseEvent(evt, { bubbles: true, cancelable: true, view: window }));
    });
    try { el.click(); } catch {}
  }

  function isGenerating() {
    const btns = [...document.querySelectorAll('button, [role="button"]')].filter(isVisible);
    return btns.some((b) => {
      const label = `${b.getAttribute('aria-label') || ''} ${b.innerText || ''}`;
      return /stop generating|stop response|dừng tạo|dừng trả lời/i.test(label);
    });
  }

  async function urlToFile(item, index) {
    const rawUrl = typeof item === 'string' ? item : item?.url;
    const customName = typeof item === 'object' && item?.name ? item.name : null;
    const customMime = typeof item === 'object' && item?.mime ? item.mime : null;

    let blob;
    if (rawUrl.startsWith('blob:') || rawUrl.startsWith('data:')) {
      const res = await fetch(rawUrl);
      blob = await res.blob();
    } else {
      try {
        const res = await fetch(rawUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        blob = await res.blob();
      } catch {
        const bgRes = await chrome.runtime.sendMessage({ type: 'MUSEFLOW_FETCH_LOCAL_URL', url: rawUrl });
        if (bgRes?.ok && bgRes?.dataUrl) {
          const res = await fetch(bgRes.dataUrl);
          blob = await res.blob();
        } else {
          throw new Error(bgRes?.error || 'Không thể tải tệp đính kèm cho Gemini');
        }
      }
    }

    const finalMime = customMime || blob.type || 'application/octet-stream';
    const guessedExt = (finalMime.split('/')[1] || 'bin').replace('jpeg', 'jpg').replace('mpeg', 'mp3').replace(/[^a-z0-9]/gi, '') || 'bin';
    const finalName = customName || `hosiflow-file-${index + 1}.${guessedExt}`;
    return new File([blob], finalName, { type: finalMime });
  }

  async function ensureGeminiTaskMode(signal) {
    const candidates = [...document.querySelectorAll('button, [role="button"], [role="tab"]')].filter(isVisible);
    const taskBtn = candidates.find((el) => {
      const txt = (el.innerText || el.textContent || '').trim();
      const lbl = (el.getAttribute('aria-label') || '').trim();
      return /^nhiệm vụ$/i.test(txt) || /^tasks?$/i.test(txt) || /nhiệm vụ|task mode/i.test(lbl);
    });
    if (taskBtn) {
      const pressed = taskBtn.getAttribute('aria-pressed') === 'true' || taskBtn.getAttribute('aria-selected') === 'true';
      if (!pressed) {
        taskBtn.click();
        await delay(600, signal);
      }
    }
  }

  async function attachFilesViaInput(files, signal) {
    let fileInput = [...document.querySelectorAll('input[type="file"]')].find((inp) => !inp.disabled);
    if (!fileInput) {
      const addBtn = [...document.querySelectorAll('button, [role="button"]')].filter(isVisible).find((b) => {
        const lbl = `${b.getAttribute('aria-label') || ''} ${b.getAttribute('mattooltip') || ''} ${b.innerText || ''}`;
        return /upload|add file|tải tệp|thêm tệp|tải lên|\+/i.test(lbl);
      });
      if (addBtn) {
        addBtn.click();
        await delay(450, signal);
        fileInput = [...document.querySelectorAll('input[type="file"]')].find((inp) => !inp.disabled);
        // Nếu bấm "+" mở ra menu (chọn "Tải tệp lên"), thử click mục menu đó
        if (!fileInput) {
          const menuItem = [...document.querySelectorAll('[role="menuitem"], button, li')].filter(isVisible).find((m) =>
            /upload|tải tệp|từ máy tính|computer|file/i.test(`${m.innerText || ''} ${m.getAttribute('aria-label') || ''}`)
          );
          if (menuItem) {
            menuItem.click();
            await delay(450, signal);
            fileInput = [...document.querySelectorAll('input[type="file"]')].find((inp) => !inp.disabled);
          }
        }
      }
    }

    if (fileInput) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files')?.set;
      const transfer = new DataTransfer();
      files.forEach((f) => transfer.items.add(f));
      if (files.length > 1) fileInput.multiple = true;
      if (setter) setter.call(fileInput, transfer.files);
      fileInput.dispatchEvent(new Event('input', { bubbles: true }));
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await delay(1400, signal);
      return true;
    }
    return false;
  }

  async function attachReferencesToGemini(references, composer, signal) {
    if (!references || references.length === 0) return;

    const files = await Promise.all(references.map((r, i) => urlToFile(typeof r === 'string' ? r : r?.url, i)));

    // Cách 1: Dán trực tiếp qua ClipboardEvent vào khung chat Gemini (Gemini Web hỗ trợ rất tốt)
    composer.focus();
    const dt = new DataTransfer();
    files.forEach((f) => dt.items.add(f));

    const pasteEvent = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    composer.dispatchEvent(pasteEvent);
    await delay(700, signal);

    // Kiểm tra xem đã có thumbnail ảnh đính kèm xuất hiện chưa
    const hasAttachmentPreview = () =>
      [...document.querySelectorAll('img[src^="blob:"], img[src^="data:image/"], [class*="preview" i] img, [class*="attachment" i] img')].some(
        (img) => isVisible(img) && img.getBoundingClientRect().width >= 32
      );

    if (hasAttachmentPreview()) {
      console.log(`[HosiFlow Gemini Adapter] ✅ Đã đính kèm ${files.length} ảnh qua Paste`);
      return;
    }

    // Cách 2: Fallback tìm <input type="file"> trên trang Gemini
    let fileInput = [...document.querySelectorAll('input[type="file"]')].find((inp) => !inp.disabled);
    if (!fileInput) {
      const addBtn = [...document.querySelectorAll('button, [role="button"]')].filter(isVisible).find((b) => {
        const lbl = `${b.getAttribute('aria-label') || ''} ${b.getAttribute('mattooltip') || ''}`;
        return /upload|add file|tải tệp|thêm tệp|image|ảnh/i.test(lbl);
      });
      if (addBtn) {
        addBtn.click();
        await delay(350, signal);
        fileInput = [...document.querySelectorAll('input[type="file"]')].find((inp) => !inp.disabled);
      }
    }

    if (fileInput) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files')?.set;
      const transfer = new DataTransfer();
      files.forEach((f) => transfer.items.add(f));
      if (files.length > 1) fileInput.multiple = true;
      if (setter) setter.call(fileInput, transfer.files);
      fileInput.dispatchEvent(new Event('input', { bubbles: true }));
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await delay(900, signal);
    }
  }

  function getGeneratedImages() {
    const imgs = [...document.querySelectorAll('img')].filter((img) => {
      if (!isVisible(img)) return false;
      const src = img.currentSrc || img.src || '';
      if (!src) return false;
      // Bỏ qua avatar, icon nhỏ
      const rect = img.getBoundingClientRect();
      if (rect.width < 140 || rect.height < 140) return false;
      // Bỏ qua ảnh preview user vừa upload ở ô nhập liệu
      if (img.closest('rich-textarea, [class*="input-area" i], [class*="composer" i]')) return false;
      return (
        src.includes('googleusercontent.com') ||
        src.startsWith('blob:') ||
        src.startsWith('data:image/') ||
        Boolean(img.closest('generated-image, single-image, [class*="generated-image" i]'))
      );
    });
    return imgs.map((img) => img.currentSrc || img.src);
  }

  function getGeneratedVideos() {
    const videos = [...document.querySelectorAll('video')].filter((vid) => {
      if (!isVisible(vid)) return false;
      const rect = vid.getBoundingClientRect();
      if (rect.width < 120 || rect.height < 120) return false;
      const src = vid.currentSrc || vid.src || vid.querySelector('source')?.src || '';
      return Boolean(src);
    });
    return videos.map((vid) => vid.currentSrc || vid.src || vid.querySelector('source')?.src || '');
  }

  function getDownloadableVideoLinks() {
    const links = [...document.querySelectorAll('a[href]')].filter(isVisible);
    return links
      .filter((a) => {
        const href = a.getAttribute('href') || '';
        const txt = `${a.innerText || ''} ${a.getAttribute('download') || ''} ${a.getAttribute('aria-label') || ''}`;
        return /\.mp4(\?|$)/i.test(href) || (/download|tải xuống/i.test(txt) && (href.startsWith('blob:') || href.includes('googleusercontent.com')));
      })
      .map((a) => a.href);
  }

  function getLastAssistantText() {
    const blocks = [...document.querySelectorAll('model-response, message-content, [class*="model-response" i], [class*="markdown" i]')].filter(isVisible);
    if (blocks.length === 0) return '';
    return (blocks[blocks.length - 1].innerText || '').trim();
  }

  async function executeGeminiTaskJob(job, signal) {
    await ensureGeminiTaskMode(signal);
    const composer = findComposer();
    if (!composer) {
      throw new Error('Không tìm thấy ô "Mô tả tác vụ" trên Gemini. Vui lòng mở https://gemini.google.com/app!');
    }

    const existingVideos = new Set(getGeneratedVideos());
    const existingLinks = new Set(getDownloadableVideoLinks());
    const prevText = getLastAssistantText();

    // 1. Đính kèm các file (.mp4, .mp3, .srt, ảnh...) nếu có
    const filesToAttach = Array.isArray(job.attach_files) && job.attach_files.length > 0
      ? job.attach_files
      : Array.isArray(job.reference_images) ? job.reference_images : [];

    if (filesToAttach.length > 0) {
      const files = await Promise.all(filesToAttach.map((item, i) => urlToFile(item, i)));
      const attached = await attachFilesViaInput(files, signal);
      if (!attached) {
        await attachReferencesToGemini(filesToAttach, composer, signal);
      }
    }

    // 2. Nhập nguyên văn Prompt Edit Skill vào ô Mô tả tác vụ
    const finalPrompt = (job.prompt || '').trim();
    setComposerText(composer, finalPrompt);

    await delay(500, signal);

    // 3. Bấm Gửi (ưu tiên nút mũi tên dưới-phải nhất, kiểm tra lại nếu chưa gửi thì Enter)
    let sendBtn = null;
    for (let i = 0; i < 4; i++) {
      sendBtn = findSendButton(composer);
      if (sendBtn) break;
      await delay(300, signal);
    }
    console.log('[HosiFlow Gemini Adapter] SendBtn:', sendBtn ? sendBtn.outerHTML.slice(0, 140) : 'NOT FOUND');
    if (sendBtn) {
      triggerRealClick(sendBtn);
      await delay(600, signal);
    }
    const stillHasText = ((composer.value || composer.innerText || composer.textContent || '').trim().length > 20);
    if (stillHasText && !isGenerating()) {
      composer.focus();
      ['keydown', 'keypress', 'keyup'].forEach((type) => {
        composer.dispatchEvent(
          new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true })
        );
      });
    }

    // 4. Chờ Gemini Nhiệm vụ xử lý (tối đa ~9.5 phút)
    const deadline = Date.now() + 570000;
    await delay(4000, signal);

    while (Date.now() < deadline) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

      const newVideos = getGeneratedVideos().filter((u) => !existingVideos.has(u));
      const newLinks = getDownloadableVideoLinks().filter((u) => !existingLinks.has(u));
      const generatingNow = isGenerating();

      if ((newVideos.length > 0 || newLinks.length > 0) && !generatingNow) {
        await delay(1500, signal);
        const targetUrl = newVideos[newVideos.length - 1] || newLinks[newLinks.length - 1];
        return { url: targetUrl, script_text: getLastAssistantText() };
      }

      const currentText = getLastAssistantText();
      if (!generatingNow && currentText && currentText !== prevText && currentText.length > 40) {
        // Đợi thêm 3s xem video có render xong ngay sau text không
        await delay(3000, signal);
        if (!isGenerating()) {
          const lateVid = getGeneratedVideos().filter((u) => !existingVideos.has(u));
          const lateLink = getDownloadableVideoLinks().filter((u) => !existingLinks.has(u));
          const url = lateVid[lateVid.length - 1] || lateLink[lateLink.length - 1] || null;
          return { url, script_text: getLastAssistantText() };
        }
      }

      await delay(1500, signal);
    }

    throw new Error('Gemini Nhiệm vụ xử lý quá thời gian chờ. Bạn hãy kiểm tra trực tiếp trên tab Gemini!');
  }

  async function executeGeminiJob(job, signal) {
    if (job.task_mode === 'gemini-task' || job.model === 'gemini-task') {
      return executeGeminiTaskJob(job, signal);
    }
    const composer = findComposer();
    if (!composer) {
      throw new Error('Không tìm thấy khung chat Gemini. Vui lòng mở https://gemini.google.com/app và đăng nhập!');
    }

    const isVideoJob = job.media_type === 'video';
    const existingMedia = new Set(isVideoJob ? getGeneratedVideos() : getGeneratedImages());

    // 1. Đính kèm ảnh tham chiếu nếu có
    if (Array.isArray(job.reference_images) && job.reference_images.length > 0) {
      await attachReferencesToGemini(job.reference_images, composer, signal);
    }

    // 2. Nhập prompt (đảm bảo Gemini hiểu rõ cần TẠO VIDEO hoặc TẠO ẢNH)
    let finalPrompt = (job.prompt || '').trim();
    if (isVideoJob && !/generate.*video|create.*video|tạo.*video/i.test(finalPrompt.slice(0, 80))) {
      finalPrompt = `Generate a video: ${finalPrompt}`;
    } else if (!isVideoJob && job.media_type === 'image' && !/generate.*image|create.*image|tạo.*ảnh/i.test(finalPrompt.slice(0, 80))) {
      finalPrompt = `Generate an image: ${finalPrompt}`;
    }

    setComposerText(composer, finalPrompt);

    await delay(400, signal);

    // 3. Gửi lệnh
    const sendBtn = findSendButton(composer);
    if (sendBtn) {
      triggerRealClick(sendBtn);
    } else {
      composer.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true })
      );
    }

    // 4. Chờ Gemini sinh ảnh / video (Video Veo tối đa 240s, Ảnh tối đa 120s)
    const timeoutMs = isVideoJob ? 240000 : 120000;
    const deadline = Date.now() + timeoutMs;
    await delay(isVideoJob ? 4000 : 2500, signal);

    let foundMediaUrl = null;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const currentList = isVideoJob ? getGeneratedVideos() : getGeneratedImages();
      const newOnes = currentList.filter((src) => !existingMedia.has(src));
      if (newOnes.length > 0 && !isGenerating()) {
        await delay(1200, signal);
        const latest = (isVideoJob ? getGeneratedVideos() : getGeneratedImages()).filter((src) => !existingMedia.has(src));
        foundMediaUrl = latest[latest.length - 1] || newOnes[newOnes.length - 1];
        break;
      }
      await delay(1200, signal);
    }

    if (!foundMediaUrl) {
      throw new Error(
        isVideoJob
          ? 'Gemini Web chưa trả về video (lưu ý: tạo video trên Gemini yêu cầu tài khoản Google AI Pro/Ultra hoặc thử lại).'
          : 'Gemini Web chưa trả về hình ảnh trong thời gian chờ. Hãy kiểm tra tab Gemini!'
      );
    }

    // Chuyển ảnh/video sang Data URL ngay trong ngữ cảnh trang Gemini (có sẵn cookie Google)
    try {
      const resp = await fetch(foundMediaUrl);
      if (resp.ok) {
        const blob = await resp.blob();
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = reject;
          reader.readAsDataURL(blob);
        });
        if (typeof dataUrl === 'string' && (dataUrl.startsWith('data:image/') || dataUrl.startsWith('data:video/'))) {
          return dataUrl;
        }
      }
    } catch {}

    return foundMediaUrl;
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === 'MUSEFLOW_EXECUTE_JOB') {
      const job = message.job;
      if (currentAbortController) currentAbortController.abort();
      currentAbortController = new AbortController();
      const signal = currentAbortController.signal;

      sendResponse({ started: true });

      executeGeminiJob(job, signal)
        .then((res) => {
          const mediaUrl = typeof res === 'string' ? res : res?.url || null;
          const scriptText = typeof res === 'object' ? res?.script_text || null : null;
          chrome.runtime.sendMessage({
            type: 'MUSEFLOW_JOB_COMPLETED',
            jobId: job.id,
            nodeId: job.node_id,
            mediaType: job.media_type,
            ok: true,
            url: mediaUrl,
            script_text: scriptText,
          });
        })
        .catch((err) => {
          chrome.runtime.sendMessage({
            type: 'MUSEFLOW_JOB_COMPLETED',
            jobId: job.id,
            nodeId: job.node_id,
            ok: false,
            error: err?.message || String(err),
          });
        });
      return false;
    }
    return false;
  });
})();
