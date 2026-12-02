/**
 * OpenCV.js asynchronous loader with local-first loading and CDN fallback.
 * Safely handles Emscripten's Module.then() non-standard thenable pattern so
 * async/await never enters an infinite microtask loop.
 */

const LOCAL_OPENCV_URL = './vendor/opencv.js';
const CDN_OPENCV_URL = 'https://docs.opencv.org/4.10.0/opencv.js';

let cvPromise = null;

/**
 * Load a script tag into the document head.
 * @param {string} src
 * @returns {Promise<void>}
 */
function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`Failed to load script: ${src}`));
    document.head.appendChild(script);
  });
}

function finalizeCv(cvObj) {
  // Emscripten defines Module.then returning Module without deleting .then,
  // which causes Promise.resolve(cv) / await to loop forever unless removed.
  if (cvObj && typeof cvObj.then === 'function') {
    try {
      delete cvObj.then;
    } catch {
      // ignore if non-configurable
    }
  }
  return cvObj;
}

/**
 * Wait until window.cv WASM runtime is fully initialized.
 * @returns {Promise<any>}
 */
function waitForCvRuntime() {
  if (typeof window.cv === 'undefined') {
    return Promise.reject(new Error('OpenCV global object was not registered.'));
  }

  if (window.cv instanceof Promise) {
    return window.cv.then((resolved) => {
      window.cv = finalizeCv(resolved);
      return window.cv;
    });
  }

  if (window.cv.calledRun && typeof window.cv.Mat === 'function') {
    return Promise.resolve(finalizeCv(window.cv));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearInterval(pollId);
      clearTimeout(timeoutId);
      resolve(finalizeCv(window.cv));
    };

    const timeoutId = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearInterval(pollId);
      reject(new Error('Timed out waiting for OpenCV WASM runtime initialization.'));
    }, 30000);

    const prevCallback = window.cv.onRuntimeInitialized;
    window.cv.onRuntimeInitialized = () => {
      if (typeof prevCallback === 'function') prevCallback();
      finish();
    };

    const pollId = setInterval(() => {
      if (window.cv && window.cv.calledRun && typeof window.cv.Mat === 'function') {
        finish();
      }
    }, 40);
  });
}

/**
 * Ensure OpenCV.js is loaded and initialized.
 * @param {(status: string) => void} [onStatus]
 * @returns {Promise<any>}
 */
export function ensureOpenCV(onStatus) {
  if (cvPromise) return cvPromise;

  cvPromise = (async () => {
    if (window.cv && window.cv.calledRun && typeof window.cv.Mat === 'function') {
      return finalizeCv(window.cv);
    }

    if (onStatus) onStatus('Loading OpenCV.js computer vision engine…');

    try {
      await loadScript(LOCAL_OPENCV_URL);
    } catch {
      if (onStatus) onStatus('Local OpenCV not found, fetching from CDN…');
      await loadScript(CDN_OPENCV_URL);
    }

    if (onStatus) onStatus('Initializing OpenCV WebAssembly runtime…');
    const cv = await waitForCvRuntime();
    if (onStatus) onStatus('OpenCV.js Ready');
    return cv;
  })().catch((err) => {
    cvPromise = null;
    throw err;
  });

  return cvPromise;
}
