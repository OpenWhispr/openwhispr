export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject): void => {
    const reader = new FileReader();
    reader.onload = (): void => {
      const dataUrl = reader.result as string;
      resolve(dataUrl.slice(dataUrl.indexOf(",") + 1));
    };
    reader.onerror = (): void => {
      reject(reader.error ?? new Error("Unable to read file"));
    };
    reader.readAsDataURL(blob);
  });
}
