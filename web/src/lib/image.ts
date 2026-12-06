// Client-side image downscaling before upload (PROTOCOL.md "Uploads").

export type PreparedFile = { name: string; mediaType: string; dataBase64: string; size: number; isImage: boolean };

const RESIZABLE = /^image\/(jpeg|png|webp|gif|bmp|heic|heif|avif)$/i;

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error ?? new Error('read failed'));
    r.readAsDataURL(blob);
  });
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const url = await readAsDataUrl(blob);
  const i = url.indexOf(',');
  return i >= 0 ? url.slice(i + 1) : url;
}

function loadImage(file: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('decode failed'));
    };
    img.src = url;
  });
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), type, quality));
}

function renameExt(name: string, ext: string): string {
  const base = name.replace(/\.[^./\\]+$/, '');
  return `${base || 'image'}.${ext}`;
}

/**
 * Downscale an image so its long edge ≤ maxEdge. JPEG quality 0.85, except a
 * small PNG (≤ 300 KB) which stays PNG (and untouched when it already fits).
 * Non-images and undecodable images are returned as-is.
 */
export async function prepareFile(file: File, maxEdge: number): Promise<PreparedFile> {
  const mediaType = file.type || 'application/octet-stream';
  const name = file.name || (mediaType.startsWith('image/') ? `图片.${mediaType.split('/')[1] || 'png'}` : '文件');
  if (!RESIZABLE.test(mediaType) || mediaType === 'image/gif') {
    return { name, mediaType, dataBase64: await blobToBase64(file), size: file.size, isImage: mediaType.startsWith('image/') };
  }
  const smallPng = mediaType === 'image/png' && file.size <= 300 * 1024;
  let img: HTMLImageElement;
  try {
    img = await loadImage(file);
  } catch {
    return { name, mediaType, dataBase64: await blobToBase64(file), size: file.size, isImage: true };
  }
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  const long = Math.max(w, h);
  if (smallPng && long <= maxEdge) {
    return { name, mediaType, dataBase64: await blobToBase64(file), size: file.size, isImage: true };
  }
  const scale = long > maxEdge ? maxEdge / long : 1;
  const cw = Math.max(1, Math.round(w * scale));
  const ch = Math.max(1, Math.round(h * scale));
  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d');
  if (!ctx) return { name, mediaType, dataBase64: await blobToBase64(file), size: file.size, isImage: true };
  const outType = smallPng ? 'image/png' : 'image/jpeg';
  if (outType === 'image/jpeg') {
    ctx.fillStyle = '#ffffff'; // transparent PNG → white, not black
    ctx.fillRect(0, 0, cw, ch);
  }
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, cw, ch);
  const blob = await canvasToBlob(canvas, outType, outType === 'image/jpeg' ? 0.85 : undefined);
  if (!blob) return { name, mediaType, dataBase64: await blobToBase64(file), size: file.size, isImage: true };
  return {
    name: outType === mediaType ? name : renameExt(name, outType === 'image/png' ? 'png' : 'jpg'),
    mediaType: outType,
    dataBase64: await blobToBase64(blob),
    size: blob.size,
    isImage: true,
  };
}
