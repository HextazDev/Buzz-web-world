import { RuntimeLoader } from '@rive-app/canvas';
import riveWasmUrl from '@rive-app/canvas/rive.wasm?url';
import riveFallbackWasmUrl from '@rive-app/canvas/rive_fallback.wasm?url';

/**
 * RIVE-02 : le runtime WebAssembly est servi par notre propre build (Vite)
 * au lieu du CDN unpkg par défaut — le plateau fonctionne sans dépendance réseau tierce.
 */
RuntimeLoader.setWasmUrl(riveWasmUrl);
RuntimeLoader.setWasmFallbackUrl(riveFallbackWasmUrl);
RuntimeLoader.setWasmThreadsUrl(null);

const availability = new Map<string, Promise<boolean>>();

/**
 * Vérifie (une seule fois par URL) qu'un fichier .riv est réellement servi.
 * Sans cela, le fallback SPA renvoie index.html et le runtime Rive logue « Bad header ».
 */
export function isRiveAssetAvailable(src: string): Promise<boolean> {
  let pending = availability.get(src);
  if (!pending) {
    pending = fetch(src, { method: 'HEAD' })
      .then((res) => res.ok && !(res.headers.get('content-type') ?? '').includes('text/html'))
      .catch(() => false);
    availability.set(src, pending);
  }
  return pending;
}
