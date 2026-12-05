export function formatAttachmentSize(size: number): string {
  if (size >= 1024 * 1024) {
    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (size >= 1024) {
    return `${Math.round(size / 1024)} KB`;
  }
  return `${size} B`;
}

export function isAudioFile(file: { mimeType: string; name: string }) {
  const mime = file.mimeType.toLowerCase();
  return mime.startsWith('audio/')
    || ((!mime || mime === 'application/octet-stream') && /\.(?:aac|flac|m4a|mp3|oga|ogg|opus|wav)$/i.test(file.name));
}
