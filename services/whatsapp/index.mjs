/**
 * Servicio con la conexion de WhatsApp para los recordatorios de la agenda (traido de Registro de Aportes, con el QR
 * expuesto en /estado para vincular el numero desde el panel).
 *
 * Vive en su propio contenedor por una razon concreta: Baileys necesita una
 * conexion permanente y credenciales guardadas en disco, mientras que la app de
 * Next.js es un contenedor que se reemplaza en cada despliegue. Si la conexion
 * viviera dentro de la app habria que reescanear el QR cada vez que se
 * despliega, y con mas de una replica habria dos sesiones sobre el mismo numero,
 * que es una de las formas mas rapidas de que WhatsApp lo bloquee.
 *
 * Expone dos rutas en la red interna, protegidas por WHATSAPP_API_SECRET:
 *
 *   GET  /estado   -> { estado, numero, qr }   (qr: el texto del QR mientras espera el escaneo)
 *   POST /enviar   -> { telefono, mensaje }
 *
 * No debe publicarse a internet: es un disparador de mensajes.
 */
import { createServer } from "node:http";
import { mkdirSync, rmSync } from "node:fs";

import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import pino from "pino";
import qrcode from "qrcode-terminal";

const PORT = Number(process.env.PORT ?? 3010);
const AUTH_DIR = process.env.AUTH_DIR ?? "/data/auth";
const SECRET = process.env.WHATSAPP_API_SECRET;
/**
 * Cuanto se espera un posible rechazo antes de dar el envio por bueno. En las
 * pruebas el 463 llego en menos de 200 ms; tres segundos dan holgura de sobra sin
 * que el boton de la aplicacion se sienta colgado.
 */
const ESPERA_RECHAZO_MS = Number(process.env.ESPERA_RECHAZO_MS ?? 3_000);

if (!SECRET) {
  console.error(
    "Falta WHATSAPP_API_SECRET. Sin el, la ruta de envio quedaria abierta a " +
      "cualquiera que alcance el contenedor, asi que el servicio no arranca.",
  );
  process.exit(1);
}

// Las credenciales tienen que sobrevivir a los despliegues: este directorio debe
// estar en un volumen. Si se pierde, hay que volver a escanear el QR.
mkdirSync(AUTH_DIR, { recursive: true });

const pinoLogger = pino({ level: process.env.LOG_LEVEL ?? "warn" });

/**
 * Mensajes que WhatsApp rechazo con el error 463, por identificador.
 *
 * El 463 significa "cuenta restringida o sin permiso para escribir a este
 * contacto": WhatsApp impide **iniciar** conversaciones nuevas, pero deja pasar
 * las que ya existen. Lo grave es que llega de forma asincrona, *despues* de que
 * `sendMessage` ya devolvio un identificador con toda normalidad. Sin mirar esto,
 * la aplicacion dice "Enviado" de un mensaje que nunca se entrego.
 *
 * Baileys solo lo escribe en el log, no emite ningun evento, y el logger se lo
 * pasamos nosotros: de ahi que se detecte envolviendolo.
 */
const rechazos = new Map();

/** Se limpia lo viejo para que el mapa no crezca sin limite. */
function anotarRechazo(msgId) {
  if (!msgId) return;
  const ahora = Date.now();
  rechazos.set(msgId, ahora);
  for (const [id, cuando] of rechazos) {
    if (ahora - cuando > 120_000) rechazos.delete(id);
  }
}

function envolverLogger(base) {
  return {
    get level() {
      return base.level;
    },
    set level(valor) {
      base.level = valor;
    },
    child: (obj) => envolverLogger(base.child(obj)),
    trace: (obj, msg) => base.trace(obj, msg),
    debug: (obj, msg) => base.debug(obj, msg),
    info: (obj, msg) => base.info(obj, msg),
    warn: (obj, msg) => {
      // El texto lo fija Baileys en messages-recv.js; si algun dia cambia,
      // dejaremos de detectarlo y volveriamos a decir "Enviado" de mas. Por eso
      // el aviso propio de abajo, que no depende de esa cadena.
      if (typeof msg === "string" && msg.includes("error 463")) {
        anotarRechazo(obj?.msgId);
        console.warn(
          `[463] WhatsApp rechazo el mensaje ${obj?.msgId} para ${obj?.from}: ` +
            "no hay conversacion previa con ese contacto.",
        );
      }
      base.warn(obj, msg);
    },
    error: (obj, msg) => base.error(obj, msg),
  };
}

const logger = envolverLogger(pinoLogger);

/** @type {"iniciando"|"esperando-qr"|"conectado"|"desvinculado"} */
let estado = "iniciando";
let numero = null;
/** Texto del QR vigente (WhatsApp lo renueva cada ~20 s); el panel lo dibuja para vincular sin entrar a los logs. */
let qrActual = null;
let sock = null;
let reintentos = 0;

/**
 * Evita que dos reconexiones se solapen. Sin esto, dos llamadas casi simultaneas
 * dejarian dos sockets vivos compitiendo por las mismas variables.
 */
let conectando = false;

async function conectar() {
  if (conectando) return;
  conectando = true;

  try {
    await conectarAhora();
  } finally {
    conectando = false;
  }
}

async function conectarAhora() {
  // Cerrar el socket anterior antes de abrir otro es imprescindible, no una
  // limpieza cosmetica: si se deja vivo, sigue recibiendo eventos y sus
  // manejadores siguen escribiendo sobre `estado`, `numero` y `sock`. Tras varios
  // ciclos de reconexion quedan varios sockets compitiendo, y los mensajes salen
  // por una sesion que WhatsApp ya no considera la vigente: los acepta, devuelve
  // identificador, y no los entrega. El sintoma es "enviado" en pantalla y nada
  // en el telefono de quien deberia recibirlo.
  if (sock) {
    try {
      sock.ev.removeAllListeners("connection.update");
      sock.ev.removeAllListeners("creds.update");
      await sock.end(undefined);
    } catch {
      // Si ya estaba caido, da igual: lo que importa es no dejarlo escuchando.
    }
    sock = null;
  }

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  // Anunciarse con la version actual reduce los rechazos de conexion; si la
  // consulta falla, Baileys usa la que trae empaquetada.
  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {
    version = undefined;
  }

  sock = makeWASocket({
    auth: state,
    version,
    logger,
    // El nombre que vera la persona en Dispositivos vinculados.
    browser: [process.env.WHATSAPP_DEVICE_NAME ?? "Facturacion - Agenda", "Chrome", "1.0.0"],
    syncFullHistory: false,
    markOnlineOnConnect: false,
  });

  // Referencia local al socket de esta conexion. Los manejadores la usan en vez
  // de la variable global: si mientras tanto se abrio otro socket, un evento
  // rezagado del viejo no debe tocar el estado del nuevo.
  const actual = sock;

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", (update) => {
    if (sock !== actual) return;

    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      estado = "esperando-qr";
      qrActual = qr;
      // `printQRInTerminal` esta retirado en esta version, asi que se dibuja
      // aqui. Se lee desde los logs del contenedor en Dokploy.
      console.log("\n=== Escanea este QR con WhatsApp del numero del servicio ===");
      console.log("WhatsApp > Dispositivos vinculados > Vincular dispositivo\n");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "open") {
      estado = "conectado";
      qrActual = null;
      reintentos = 0;
      numero = actual.user?.id?.split(":")[0] ?? null;
      console.log(`Conectado como ${numero}`);
    }

    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;

      if (code === DisconnectReason.loggedOut) {
        // El dispositivo se quito desde el telefono (o el numero se migro a
        // WhatsApp Business, que reinicia la lista de vinculados). Las
        // credenciales ya no sirven para nada.
        //
        // Se borran y se reconecta para que salga un QR nuevo. Antes solo se
        // avisaba por consola, y eso funcionaba porque /data se perdia en cada
        // reinicio; con el volumen ya no: las credenciales muertas sobrevivirian
        // al reinicio, se recargarian, WhatsApp devolveria 401 otra vez y el
        // servicio quedaria atascado en "desvinculado" sin dar ningun QR.
        //
        // No hay riesgo de bucle: sin credenciales, la reconexion se queda
        // esperando el escaneo en vez de volver a fallar.
        numero = null;
        estado = "iniciando";
        // No se pone `sock` a null aqui a proposito: lo cierra la reconexion, y
        // dejarlo en null haria que ese cierre no lo alcanzara y el socket
        // quedaria vivo escuchando.
        console.warn(
          "La sesion se cerro desde el telefono. Borrando credenciales y " +
            "generando un QR nuevo.",
        );
        try {
          rmSync(AUTH_DIR, { recursive: true, force: true });
          mkdirSync(AUTH_DIR, { recursive: true });
        } catch (error) {
          estado = "desvinculado";
          console.error(
            `No se pudieron borrar las credenciales de ${AUTH_DIR}. ` +
              "Hay que borrarlas a mano y reiniciar.",
            error,
          );
          return;
        }
        setTimeout(() => {
          conectar().catch((error) =>
            console.error("Fallo al reconectar tras la desvinculacion", error),
          );
        }, 1_000);
        return;
      }

      // El 515 es normal justo despues de escanear: pide reiniciar la conexion.
      const espera =
        code === DisconnectReason.restartRequired
          ? 0
          : Math.min(30_000, 2_000 * 2 ** reintentos);
      reintentos += 1;
      estado = "iniciando";
      console.warn(`Conexion cerrada (${code ?? "sin codigo"}); reintento en ${espera}ms`);
      setTimeout(() => {
        conectar().catch((error) => console.error("Fallo al reconectar", error));
      }, espera);
    }
  });
}

// ---------------------------------------------------------------------------
// Envio
// ---------------------------------------------------------------------------

/**
 * Los envios se serializan y se espacian con una pausa variable.
 *
 * No es un capricho: los patrones de tiempo roboticos son una de las senales
 * que WhatsApp usa para detectar automatizacion. Mandar cuatro mensajes en el
 * mismo instante es justo lo que no conviene.
 */
let cola = Promise.resolve();
let ultimoEnvio = 0;

function enColaDeEnvio(tarea) {
  const resultado = cola.then(async () => {
    const desde = Date.now() - ultimoEnvio;
    const pausa = 2_000 + Math.floor(Math.random() * 3_000);
    if (ultimoEnvio > 0 && desde < pausa) {
      await new Promise((r) => setTimeout(r, pausa - desde));
    }
    try {
      return await tarea();
    } finally {
      ultimoEnvio = Date.now();
    }
  });
  // La cola no debe romperse si una tarea falla.
  cola = resultado.then(
    () => undefined,
    () => undefined,
  );
  return resultado;
}

async function enviar(telefono, mensaje) {
  if (estado !== "conectado" || !sock) {
    throw Object.assign(new Error(`WhatsApp no esta conectado (${estado})`), {
      status: 503,
    });
  }

  const digitos = String(telefono).replace(/\D/g, "");
  if (digitos.length < 8) {
    throw Object.assign(new Error("Telefono invalido"), { status: 400 });
  }

  // Se pregunta a WhatsApp en vez de construir el identificador a mano: asi se
  // detecta que el numero no tiene cuenta antes de enviar al vacio, y se usa el
  // jid que WhatsApp considere correcto.
  const encontrados = await sock.onWhatsApp(digitos);
  const destino = encontrados?.find((r) => r.exists);
  if (!destino) {
    throw Object.assign(
      new Error("Ese numero no tiene cuenta de WhatsApp"),
      { status: 422 },
    );
  }

  // Un instante de "escribiendo..." antes del mensaje: mas parecido a una
  // persona que un envio seco.
  try {
    await sock.presenceSubscribe(destino.jid);
    await sock.sendPresenceUpdate("composing", destino.jid);
    await new Promise((r) => setTimeout(r, 800 + Math.floor(Math.random() * 1_200)));
    await sock.sendPresenceUpdate("paused", destino.jid);
  } catch {
    // La presencia es decorativa: si falla, el mensaje se manda igual.
  }

  const enviado = await sock.sendMessage(destino.jid, { text: mensaje });
  const msgId = enviado?.key?.id ?? null;

  // `sendMessage` devuelve en cuanto WhatsApp acepta el mensaje, no cuando lo
  // entrega. El rechazo por 463 llega unos instantes despues, asi que hay que
  // esperarlo antes de contestar: decir "enviado" y que no llegue es peor que
  // tardar dos segundos en dar la respuesta correcta.
  if (msgId) {
    const limite = Date.now() + ESPERA_RECHAZO_MS;
    while (Date.now() < limite) {
      if (rechazos.has(msgId)) {
        rechazos.delete(msgId);
        throw Object.assign(
          new Error(
            "WhatsApp no permite iniciar la conversacion con ese numero. Hace " +
              "falta que esa persona te escriba primero, o escribirle una vez a " +
              "mano desde el telefono.",
          ),
          { status: 422 },
        );
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  return { jid: destino.jid, id: msgId };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function autorizado(req) {
  const header = req.headers.authorization ?? "";
  const enviado = header.startsWith("Bearer ") ? header.slice(7) : header;
  // Comparacion de igual longitud primero para no filtrar el largo del secreto.
  return enviado.length === SECRET.length && enviado === SECRET;
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

const server = createServer((req, res) => {
  // Sonda de vida sin secreto, para que el orquestador pueda comprobar el
  // contenedor sin conocerlo.
  if (req.method === "GET" && req.url === "/salud") {
    return json(res, 200, { ok: true });
  }

  if (!autorizado(req)) {
    return json(res, 401, { error: "No autorizado" });
  }

  if (req.method === "GET" && req.url === "/estado") {
    return json(res, 200, { estado, numero, qr: estado === "esperando-qr" ? qrActual : null });
  }

  if (req.method === "POST" && req.url === "/enviar") {
    let cuerpo = "";
    req.on("data", (chunk) => {
      cuerpo += chunk;
      // Un recordatorio son unos cientos de bytes; nada legitimo llega a 100 KB.
      if (cuerpo.length > 100_000) req.destroy();
    });
    req.on("end", async () => {
      try {
        const { telefono, mensaje } = JSON.parse(cuerpo);
        if (!telefono || !mensaje) {
          return json(res, 400, { error: "Faltan telefono o mensaje" });
        }
        const resultado = await enColaDeEnvio(() => enviar(telefono, mensaje));
        json(res, 200, { ok: true, ...resultado });
      } catch (error) {
        const status = error?.status ?? 500;
        if (status >= 500) console.error("Fallo al enviar", error);
        json(res, status, { error: error?.message ?? "Error al enviar" });
      }
    });
    return;
  }

  json(res, 404, { error: "No encontrado" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Servicio de WhatsApp escuchando en ${PORT}`);
  console.log(`Credenciales en ${AUTH_DIR}`);
});

conectar().catch((error) => {
  console.error("No se pudo iniciar la conexion", error);
  process.exit(1);
});
