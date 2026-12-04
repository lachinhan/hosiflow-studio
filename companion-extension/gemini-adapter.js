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
    ];
    for (const sel of selectors) {
      const found = [...document.querySelectorAll(sel)].find(isVisible);
      if (found) return found;
    }
    return null;
  }

  function findSendButton() {
    const candidates = [...document.querySelectorAll('button, [role="button"]')].filter(isVisible);
    return (
      candidates.find((b) => {
        const label = `${b.getAttribute('aria-label') || ''} ${b.getAttribute('mattooltip') || ''} ${b.className || ''}`;
        return /send|gửi|submit/i.test(label) && !b.disabled;
      }) || null
    );
  }

  function isGenerating() {
    const btns = [...document.querySelectorAll('button, [role="button"]')].filter(isVisible);
    return btns.some((b) => {
      const label = `${b.getAttribute('aria-label') || ''} ${b.innerText || ''}`;
      return /stop generating|stop response|dừng tạo|dừng trả lời/i.test(label);
    });
  }

  async function urlToFile(url, index) {
    let blob;
    if (url.startsWith('blob:') || url.startsWith('data:')) {
      const res = await fetch(url);
      blob = await res.blob();
    } else {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        blob = await res.blob();
      } catch {
        const bgRes = await chrome.runtime.sendMessage({ type: 'MUSEFLOW_FETCH_LOCAL_URL', url });
        if (bgRes?.ok && bgRes?.dataUrl) {
          const res = await fetch(bgRes.dataUrl);
          blob = await res.blob();
        } else {
          throw new Error(bgRes?.error || 'Không thể tải ảnh tham chiếu cho Gemini');
        }
      }
    }
    const mime = blob.type && blob.type.startsWith('image/') ? blob.type : 'image/png';
    const ext = (mime.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/[^a-z0-9]/gi, '') || 'png';
    return new File([blob], `hosiflow-ref-${index + 1}.${ext}`, { type: mime });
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

  async function executeGeminiJob(job, signal) {
    const composer = findComposer();
    if (!composer) {
      throw new Error('Không tìm thấy khung chat Gemini. Vui lòng mở https://gemini.google.com/app và đăng nhập!');
    }

    const existingImages = new Set(getGeneratedImages());

    // 1. Đính kèm ảnh tham chiếu nếu có
    if (Array.isArray(job.reference_images) && job.reference_images.length > 0) {
      await attachReferencesToGemini(job.reference_images, composer, signal);
    }

    // 2. Nhập prompt (đảm bảo Gemini hiểu rõ cần TẠO HÌNH ẢNH nếu media_type === 'image')
    let finalPrompt = (job.prompt || '').trim();
    if (job.media_type === 'image' && !/generate.*image|create.*image|tạo.*ảnh/i.test(finalPrompt.slice(0, 80))) {
      finalPrompt = `Generate an image: ${finalPrompt}`;
    }

    composer.focus();
    if (composer.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (setter) setter.call(composer, finalPrompt);
      else composer.value = finalPrompt;
      composer.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      composer.textContent = finalPrompt;
      composer.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: finalPrompt }));
    }

    await delay(400, signal);

    // 3. Gửi lệnh
    const sendBtn = findSendButton();
    if (sendBtn) {
      sendBtn.click();
    } else {
      composer.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true })
      );
    }

    // 4. Chờ Gemini sinh ảnh (tối đa 120s)
    const deadline = Date.now() + 120000;
    await delay(2500, signal);

    let foundImageUrl = null;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const currentImages = getGeneratedImages();
      const newOnes = currentImages.filter((src) => !existingImages.has(src));
      if (newOnes.length > 0 && !isGenerating()) {
        // Đợi thêm 1s cho ảnh nét hoàn toàn
        await delay(1000, signal);
        const latest = getGeneratedImages().filter((src) => !existingImages.has(src));
        foundImageUrl = latest[latest.length - 1] || newOnes[newOnes.length - 1];
        break;
      }
      await delay(1000, signal);
    }

    if (!foundImageUrl) {
      throw new Error('Gemini Web chưa trả về hình ảnh trong thời gian chờ. Hãy kiểm tra tab Gemini!');
    }

    // Chuyển ảnh sang Data URL ngay trong ngữ cảnh trang Gemini (có sẵn cookie Google)
    try {
      const resp = await fetch(foundImageUrl);
      if (resp.ok) {
        const blob = await resp.blob();
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = reject;
          reader.readAsDataURL(blob);
        });
        if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/')) {
          return dataUrl;
        }
      }
    } catch {}

    return foundImageUrl;
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === 'MUSEFLOW_EXECUTE_JOB') {
      const job = message.job;
      if (currentAbortController) currentAbortController.abort();
      currentAbortController = new AbortController();
      const signal = currentAbortController.signal;

      sendResponse({ started: true });

      executeGeminiJob(job, signal)
        .then((imageUrl) => {
          chrome.runtime.sendMessage({
            type: 'MUSEFLOW_JOB_COMPLETED',
            jobId: job.id,
            nodeId: job.node_id,
            ok: true,
            url: imageUrl,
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
