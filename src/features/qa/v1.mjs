export const EXTERNAL_QA_MODULE_VERSION = '1.0.0';

/**
 * Returns whether external macOS app QA and capture are supported on the given platform.
 * Windows must never execute macOS/iOS app capture or release QA.
 */
export function isExternalQaSupported(platform = process.platform) {
  return platform === 'darwin';
}

/**
 * Returns the external-qa module capability summary for Admin Manager and status APIs.
 */
export function getExternalQaStatus(platform = process.platform) {
  return {
    version: EXTERNAL_QA_MODULE_VERSION,
    platform,
    supported: isExternalQaSupported(platform),
    capabilities: isExternalQaSupported(platform) ? ['app.capture'] : []
  };
}

/**
 * Builds validated `screencapture` arguments for capturing an app window or screen to a `.png` file.
 */
export function buildCaptureArgs(outputPath, windowId = null) {
  if (typeof outputPath !== 'string') {
    throw new TypeError('outputPath must be a string');
  }
  const trimmed = outputPath.trim();
  if (!trimmed || trimmed.includes('\0') || !trimmed.toLowerCase().endsWith('.png')) {
    throw new TypeError('outputPath must be a non-empty .png path without null bytes');
  }
  const args = ['-x'];
  if (windowId !== null && windowId !== undefined && windowId !== '') {
    const numericId = Number(windowId);
    if (!Number.isInteger(numericId) || numericId <= 0) {
      throw new TypeError('windowId must be a positive integer when provided');
    }
    args.push('-l', String(numericId));
  }
  args.push(trimmed);
  return args;
}
