import { ImageResponse } from "next/og";

// Ícono al guardar la página en la pantalla de inicio (iOS no usa el SVG). La misma marca que `icon.svg`, a sangre:
// el sistema le pone las esquinas redondeadas.
export const size = { width: 180, height: 180 };
export const contentType = "image/png";

const mark = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#73dee9"/><stop offset="1" stop-color="#0094c3"/></linearGradient></defs>
  <rect width="36" height="36" fill="url(#g)"/>
  <path d="M11 8.5h14a1 1 0 0 1 1 1V28l-2.5-1.6L21 28l-3-1.6L15 28l-2.5-1.6L10 28V9.5a1 1 0 0 1 1-1Z" fill="#04111c"/>
  <path d="M14 14h8M14 18h8M14 22h4.5" stroke="#73dee9" stroke-width="1.8" stroke-linecap="round" fill="none"/>
</svg>`;

export default function AppleIcon() {
  return new ImageResponse(
    // eslint-disable-next-line @next/next/no-img-element -- ImageResponse no usa next/image
    <img src={`data:image/svg+xml;base64,${Buffer.from(mark).toString("base64")}`} width={180} height={180} alt="" />,
    size,
  );
}
