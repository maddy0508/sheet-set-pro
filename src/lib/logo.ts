/**
 * Turning the operator's logo file into something a workspace can hold.
 *
 * The logo travels with the workspace row and is captured into every issued document, so it has
 * to stay small. It is scaled to fit a square of `LOGO_MAX_PX` and re-encoded as PNG, which keeps
 * transparency and means one stored format to draw.
 */

export const LOGO_MAX_PX = 512;

/** The largest size that fits inside a square of `max`, preserving the aspect ratio. */
export function fitWithin(width: number, height: number, max = LOGO_MAX_PX): { width: number; height: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: 0, height: 0 };
  }
  const scale = Math.min(1, max / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

const readAsBitmap = async (file: Blob): Promise<{ width: number; height: number; draw: (context: CanvasRenderingContext2D, w: number, h: number) => void }> => {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(file);
    return { width: bitmap.width, height: bitmap.height, draw: (context, w, h) => context.drawImage(bitmap, 0, 0, w, h) };
  }
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error('That file could not be read as an image.'));
      element.src = url;
    });
    return {
      width: image.naturalWidth,
      height: image.naturalHeight,
      draw: (context, w, h) => context.drawImage(image, 0, 0, w, h),
    };
  } finally {
    URL.revokeObjectURL(url);
  }
};

/** Reads an image file into a PNG data URL no larger than `LOGO_MAX_PX` on its longest side. */
export async function logoDataUrlFromFile(file: File): Promise<string> {
  if (!file.type.startsWith('image/')) throw new Error('Choose a PNG or JPEG image.');
  const source = await readAsBitmap(file);
  const size = fitWithin(source.width, source.height);
  if (size.width === 0) throw new Error('That image has no size to draw.');

  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('This device cannot prepare the image.');
  source.draw(context, size.width, size.height);
  return canvas.toDataURL('image/png');
}
