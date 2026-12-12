import { ImageResponse } from "next/og";
import { bookingPreview } from "@/lib/booking-preview";

// Imagen de la vista previa del enlace del portal: el nombre del negocio, la invitación y sus servicios.
export const alt = "Reserva tu cita en línea";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

const INK = "#04111c";
const LARIMAR = "#73dee9";
const DEEP = "#0094c3";

export default async function Image({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const info = await bookingPreview(slug);
  const name = info?.businessName ?? "Reserva tu cita";
  const services = info?.services.slice(0, 3) ?? [];
  const nameSize = name.length > 26 ? 64 : name.length > 16 ? 80 : 96;

  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        background: `linear-gradient(135deg, ${INK} 0%, #08263a 60%, #0b3a52 100%)`,
        color: "white",
        padding: 72,
        fontFamily: "sans-serif",
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", flex: 1, paddingRight: 48 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 14, color: LARIMAR, fontSize: 30 }}>
          <div style={{ width: 14, height: 14, borderRadius: 7, background: LARIMAR, display: "flex" }} />
          Reserva en línea
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
          <div style={{ display: "flex", fontSize: nameSize, fontWeight: 700, lineHeight: 1.05, letterSpacing: -2 }}>{name}</div>
          <div style={{ display: "flex", fontSize: 36, color: "rgba(255,255,255,0.78)" }}>Elige el día y la hora, sin llamar.</div>
        </div>
        <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
          {services.map((s) => (
            <div
              key={s}
              style={{
                display: "flex",
                padding: "12px 24px",
                borderRadius: 999,
                background: "rgba(115,222,233,0.14)",
                border: "2px solid rgba(115,222,233,0.4)",
                color: LARIMAR,
                fontSize: 28,
              }}
            >
              {s.length > 28 ? `${s.slice(0, 27)}…` : s}
            </div>
          ))}
        </div>
      </div>

      {/* Un calendario estilizado con el día elegido. */}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          width: 340,
          alignSelf: "center",
          borderRadius: 32,
          background: "white",
          color: INK,
          overflow: "hidden",
          boxShadow: "0 30px 60px rgba(0,0,0,0.35)",
        }}
      >
        <div style={{ display: "flex", height: 70, background: `linear-gradient(135deg, ${LARIMAR}, ${DEEP})` }} />
        <div style={{ display: "flex", flexWrap: "wrap", padding: 26, gap: 12 }}>
          {Array.from({ length: 20 }, (_, i) => (
            <div
              key={i}
              style={{
                display: "flex",
                width: 45,
                height: 45,
                borderRadius: 23,
                background: i === 11 ? DEEP : i % 7 === 6 ? "#eef2f5" : "rgba(0,148,195,0.12)",
              }}
            />
          ))}
        </div>
        <div style={{ display: "flex", margin: "0 26px 26px", padding: "16px 0", borderRadius: 16, background: INK, color: LARIMAR, fontSize: 28, justifyContent: "center", alignItems: "center", gap: 10 }}>
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke={LARIMAR} strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
            <path d="M5 12.5l4.5 4.5L19 7.5" />
          </svg>
          Cita reservada
        </div>
      </div>
    </div>,
    size,
  );
}
