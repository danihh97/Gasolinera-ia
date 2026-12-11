// api/actualizar-precios.js

const REDIS_PREFIX = "ahorrafuel:estaciones:v4:";

// Estaciones excluidas manualmente por no ser válidas para AhorraFuel.
// Se utiliza IDEESS para no depender del nombre o la dirección.
const ESTACIONES_EXCLUIDAS = new Set([
  "9701" // MOEVE-ARROCEROS B.G.
]);

// Si una actualización falla, se siguen sirviendo los datos anteriores.
const REDIS_TTL = 24 * 60 * 60; // 24 horas

const FETCH_ATTEMPTS = 3;
const FETCH_RETRY_DELAY_MS = 1500;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getErrorDetails(error) {
  const cause = error?.cause;
  const causeCode = cause?.code || cause?.errno || "";
  const causeMessage = cause?.message || "";

  return [
    error?.message || String(error),
    causeCode ? `Código: ${causeCode}` : "",
    causeMessage && causeMessage !== error?.message
      ? `Detalle: ${causeMessage}`
      : ""
  ].filter(Boolean).join(" | ");
}

/**
 * Fetch con timeout, reintentos y errores identificados por servicio.
 * Reintenta errores de red, HTTP 429 y HTTP 5xx.
 */
async function fetchWithRetry(url, options = {}, config = {}) {
  const {
    label = "Servicio externo",
    attempts = FETCH_ATTEMPTS,
    timeoutMs = 20000
  } = config;

  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      console.log(`[${label}] Intento ${attempt}/${attempts}...`);

      const response = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(timeoutMs)
      });

      if (response.ok) {
        console.log(`[${label}] Respuesta HTTP ${response.status}.`);
        return response;
      }

      const responseBody = await response.text().catch(() => "");
      const error = new Error(
        `${label}: HTTP ${response.status}${responseBody ? ` - ${responseBody.slice(0, 500)}` : ""}`
      );

      // Los errores 4xx (salvo 429) normalmente requieren corregir
      // credenciales o petición; repetirlos no suele ayudar.
      if (response.status !== 429 && response.status < 500) {
        throw error;
      }

      lastError = error;
      console.error(`[${label}] Error temporal: ${error.message}`);
    } catch (error) {
      lastError = error;
      console.error(
        `[${label}] Fallo en intento ${attempt}/${attempts}: ${getErrorDetails(error)}`
      );

      // No repetir errores HTTP 4xx definitivos.
      if (
        /^.*HTTP 4\d\d/.test(error?.message || "") &&
        !/HTTP 429/.test(error?.message || "")
      ) {
        throw error;
      }
    }

    if (attempt < attempts) {
      await sleep(FETCH_RETRY_DELAY_MS * attempt);
    }
  }

  throw new Error(
    `${label}: agotados ${attempts} intentos. Último error: ${getErrorDetails(lastError)}`
  );
}

function getRedisBaseUrl() {
  const raw = process.env.UPSTASH_REDIS_REST_URL;

  if (!raw) {
    throw new Error("Falta UPSTASH_REDIS_REST_URL");
  }

  return raw.replace(/\/+$/, "").replace(/\/pipeline$/, "");
}

async function redisPipeline(commands) {
  if (!Array.isArray(commands) || commands.length === 0) {
    return [];
  }

  const baseUrl = getRedisBaseUrl();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;

  if (!token) {
    throw new Error("Falta UPSTASH_REDIS_REST_TOKEN");
  }

  const response = await fetchWithRetry(
    `${baseUrl}/pipeline`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(commands)
    },
    {
      label: "UPSTASH REDIS",
      attempts: 3,
      timeoutMs: 20000
    }
  );

  const text = await response.text();

  let results;

  try {
    results = JSON.parse(text);
  } catch {
    throw new Error(`UPSTASH REDIS: respuesta JSON inválida: ${text.slice(0, 500)}`);
  }

  if (!Array.isArray(results)) {
    throw new Error("UPSTASH REDIS: respuesta inesperada (no es un array)");
  }

  const error = results.find(item => item && item.error);

  if (error) {
    throw new Error(`UPSTASH REDIS: error en Pipeline: ${error.error}`);
  }

  return results;
}

function crearLotes(commands) {
  const MAX_BYTES = 6 * 1024 * 1024;
  const lotes = [];
  let actual = [];
  let tamano = 2;

  for (const command of commands) {
    const commandSize = Buffer.byteLength(JSON.stringify(command), "utf8") + 1;

    if (actual.length > 0 && tamano + commandSize > MAX_BYTES) {
      lotes.push(actual);
      actual = [];
      tamano = 2;
    }

    actual.push(command);
    tamano += commandSize;
  }

  if (actual.length > 0) {
    lotes.push(actual);
  }

  return lotes;
}

/**
 * Agrupa únicamente las estaciones de venta al público.
 *
 * NO elimina estaciones por antigüedad.
 * Guardamos IDEESS y Remisión para poder analizarlas posteriormente.
 */
function agruparPorProvincia(data) {
  const provincias = new Map();
  const estaciones = data.ListaEESSPrecio || [];

  let descartadasNoPublicas = 0;
  let estacionesSinIDEESS = 0;
  let duplicadas = 0;

  const idsVistos = new Set();

  for (const estacion of estaciones) {
    const tipoVenta = String(estacion["Tipo Venta"] || "").trim().toUpperCase();
    const ideess = String(estacion["IDEESS"] || "").trim();

    // 1. SOLO VENTA AL PÚBLICO GENERAL
    if (tipoVenta !== "P") {
      descartadasNoPublicas++;
      continue;
    }

    // 2. IDEESS
    if (ESTACIONES_EXCLUIDAS.has(ideess)) {
      console.log(`Estación excluida manualmente: IDEESS ${ideess}`);
      continue;
    }

    let idInterno = ideess;

    if (!idInterno) {
      const partesId = [
        estacion["Rótulo"],
        estacion["Dirección"],
        estacion["Localidad"],
        estacion["C.P."],
        estacion["Latitud"],
        estacion["Longitud (WGS84)"]
      ].map(v => String(v || "").trim().toUpperCase());

      idInterno = `SIN_IDEESS_${partesId.join("|")}`;
      estacionesSinIDEESS++;
    }

    // 3. EVITAR DUPLICADOS
    if (idsVistos.has(idInterno)) {
      duplicadas++;
      continue;
    }

    idsVistos.add(idInterno);

    // 4. PROVINCIA
    const provinciaOriginal = String(estacion["IDProvincia"] || "").trim();

    if (!provinciaOriginal) {
      continue;
    }

    const provincia = provinciaOriginal.padStart(2, "0");

    if (!provincias.has(provincia)) {
      provincias.set(provincia, []);
    }

    // 5. PRECIOS
    const precio95 = parseFloat(String(estacion["Precio Gasolina 95 E5"] || "").replace(",", "."));
    const precio98 = parseFloat(String(estacion["Precio Gasolina 98 E5"] || "").replace(",", "."));
    const diesel = parseFloat(String(estacion["Precio Gasoleo A"] || "").replace(",", "."));

    // 6. DATOS INTERNOS
    provincias.get(provincia).push({
      // IDEESS: solo uso interno, no se muestra al usuario en gasolineras.js.
      id: idInterno,
      nombre: estacion["Rótulo"] || "Gasolinera",
      direccion: estacion["Dirección"] || "",
      localidad: estacion["Localidad"] || "",
      municipio: estacion["Municipio"] || "",
      codigoPostal: estacion["C.P."] || "",
      provincia: estacion["Provincia"] || "",
      precio95: Number.isFinite(precio95) ? precio95 : null,
      precio98: Number.isFinite(precio98) ? precio98 : null,
      diesel: Number.isFinite(diesel) ? diesel : null,
      latitud: estacion["Latitud"] || "",
      longitud: estacion["Longitud (WGS84)"] || "",
      horario: estacion["Horario"] || "",
      // Se conserva para futuras comprobaciones.
      tipoVenta,
      remision: estacion["Remisión"] || ""
    });
  }

  console.log(`Estaciones oficiales recibidas: ${estaciones.length}`);
  console.log(`Descartadas por venta no pública: ${descartadasNoPublicas}`);
  console.log(`Estaciones públicas sin IDEESS (conservadas): ${estacionesSinIDEESS}`);
  console.log(`Duplicadas por IDEESS: ${duplicadas}`);

  return provincias;
}

async function actualizarRedis(data) {
  const provincias = agruparPorProvincia(data);

  // Protección: no permitir una actualización vacía que pueda dar
  // una falsa impresión de que se han actualizado los precios.
  if (provincias.size === 0) {
    throw new Error(
      "Los datos oficiales no contienen provincias con estaciones públicas válidas. Redis no se ha modificado."
    );
  }

  let totalEstaciones = 0;

  for (const estaciones of provincias.values()) {
    totalEstaciones += estaciones.length;
  }

  if (totalEstaciones === 0) {
    throw new Error(
      "La descarga oficial no contiene estaciones públicas válidas. Redis no se ha modificado."
    );
  }

  const cacheTime = Date.now();
  const commands = [];

  for (const [provincia, estaciones] of provincias.entries()) {
    const valor = {
      cacheTime,
      fecha: data.Fecha || "",
      provincia,
      estaciones
    };

    commands.push([
      "SET",
      `${REDIS_PREFIX}${provincia}`,
      JSON.stringify(valor),
      "EX",
      REDIS_TTL
    ]);
  }

  const lotes = crearLotes(commands);

  console.log(`Actualizando ${provincias.size} provincias...`);
  console.log(`Se utilizarán ${lotes.length} lotes.`);

  for (let i = 0; i < lotes.length; i++) {
    console.log(`Guardando lote ${i + 1}/${lotes.length}...`);
    await redisPipeline(lotes[i]);
  }

  console.log("Redis actualizado correctamente.");
  console.log(`Estaciones públicas válidas: ${totalEstaciones}`);

  return {
    provincias: provincias.size,
    estaciones: totalEstaciones,
    fecha: data.Fecha || ""
  };
}

export default async function handler(req, res) {
  let faseActual = "inicio";

  try {
    // Solo permitimos POST
    if (req.method !== "POST") {
      return res.status(405).json({ error: "Método no permitido" });
    }

    // Comprobamos el token secreto
    const token = process.env.ACTUALIZAR_PRECIOS_TOKEN;

    if (!token) {
      console.error("Falta ACTUALIZAR_PRECIOS_TOKEN en Vercel");

      return res.status(500).json({
        ok: false,
        error: "Falta configurar el token de actualización"
      });
    }

    const authorization = req.headers.authorization || "";

    if (authorization !== `Bearer ${token}`) {
      return res.status(401).json({ ok: false, error: "No autorizado" });
    }

    console.log("Iniciando actualización automática...");

    // DESCARGAR DATOS OFICIALES
    faseActual = "descarga de la API oficial MITECO";

    const response = await fetchWithRetry(
      "https://energia.serviciosmin.gob.es/ServiciosRestCarburantes/PreciosCarburantes/EstacionesTerrestres/",
      {
        headers: {
          "User-Agent": "AhorraFuel/1.0",
          "Accept": "application/json"
        }
      },
      {
        label: "MITECO API",
        attempts: 3,
        timeoutMs: 25000
      }
    );

    let data;

    try {
      data = await response.json();
    } catch (error) {
      throw new Error(`MITECO API: no se pudo interpretar el JSON: ${getErrorDetails(error)}`);
    }

    if (!data || !Array.isArray(data.ListaEESSPrecio)) {
      throw new Error("MITECO API: devolvió un formato inesperado (falta ListaEESSPrecio).");
    }

    if (data.ListaEESSPrecio.length === 0) {
      throw new Error("MITECO API: devolvió cero estaciones. Redis no se modificará.");
    }

    console.log(`Recibidas ${data.ListaEESSPrecio.length} estaciones.`);

    // ACTUALIZAR REDIS
    faseActual = "actualización de Redis Upstash";

    const resultado = await actualizarRedis(data);

    return res.status(200).json({
      ok: true,
      mensaje: "Precios actualizados correctamente",
      fecha: resultado.fecha,
      provincias: resultado.provincias,
      estaciones: resultado.estaciones
    });
  } catch (error) {
    const detalle = getErrorDetails(error);

    console.error(`ERROR EN FASE "${faseActual}": ${detalle}`);
    console.error(error?.stack || error);

    return res.status(500).json({
      ok: false,
      fase: faseActual,
      error: detalle || "No se pudieron actualizar los precios."
    });
  }
}
