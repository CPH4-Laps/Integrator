#!/usr/bin/env node
// Reglas deterministas de la revision Gemini (29-dic-2026). Misma logica que mail.taxonomy_reglas_aplicar.
// Sin dependencias. No inventa categorias. Datos de prueba: example.test.
'use strict';

const RESERVAS = '06 COMPRAS Y SERVICIOS/Reservas';
const CARRERA = '02 TRABAJO/Carrera profesional';
const MARKETING = '08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones';
const BOLETINES = '08 INFORMACIÓN Y SUSCRIPCIONES/Boletines';
const PAPELERA = '10 ARCHIVO Y CONTROL/Candidato a papelera';
const SIN = '10 ARCHIVO Y CONTROL/Sin clasificar';
const NOTIF = '10 ARCHIVO Y CONTROL/Notificaciones automáticas';
const PAGOS = '05 FINANZAS/Pagos';
const PEDIDOS = '06 COMPRAS Y SERVICIOS/Pedidos y envíos';
const REF = '10 ARCHIVO Y CONTROL/Referencia futura';
const FAMILIA = '04 PERSONAL/Familia';
const NOTICIAS = '08 INFORMACIÓN Y SUSCRIPCIONES/Noticias';
const EMPLEO = '02 TRABAJO/Empleo actual';
const PROYECTOS = '02 TRABAJO/Proyectos';
const EVENTOS = '04 PERSONAL/Eventos y viajes';
const BANCOS = '05 FINANZAS/Bancos';
const SEGUROS = '05 FINANZAS/Seguros';
const ALERTAS = '07 CUENTAS Y SEGURIDAD/Alertas de seguridad';
const REVISION = '01 ACCIÓN/Requiere revisión';
const ENTIDADES = '09 TRÁMITES Y DOCUMENTOS/Entidades públicas';
const LECTURA = '08 INFORMACIÓN Y SUSCRIPCIONES/Lectura pendiente';
const WEBINARS = '08 INFORMACIÓN Y SUSCRIPCIONES/Webinars';
const FACTURAS = '06 COMPRAS Y SERVICIOS/Facturas';
const RECUP = '07 CUENTAS Y SEGURIDAD/Recuperación de cuentas';
const CLIENTES = '02 TRABAJO/Clientes y proveedores';

const norm = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const uniq = (a) => [...new Set(a)].sort();
const drop = (r, xs) => r.filter((x) => !xs.includes(x));

function aplicar(email, labels) {
  let r = [...(labels || [])];
  const s = norm(email.subject);
  const cuerpo = norm(String(email.body || '').slice(0, 1500));
  const de = norm(`${email.from_name || ''} ${email.from_addr || ''}`);
  const d = norm((email.from_addr || '').split('@')[1] || '');
  const txt = `${s} ${cuerpo}`;
  const papelera = email.papelera !== false;
  const reservaReal = /(reserva confirmada|booking confirm|check-?in|localizador|codigo de reserva|itinerario|tu vuelo)/.test(txt);
  const alertaReal = /(alerta de seguridad|security alert|nuevo inicio de sesion|new sign-?in|otp|codigo de verificacion|transaccion|fraude)/.test(txt);
  const vende = /([1-9][0-9]? ?% ?(de )?(descuento|dcto|off)|descuento|dcto|\boff\b|cupon|coupon|precio|comprar|tarifa|desde \$)/.test(txt);

  if (email.apple_note) return uniq(r);

  if (/dentalsoft/.test(d) || /dentalsoft/.test(de)
      || /(dentalsoft|odontolog|cita (odont|dental|medic)|consulta odont|confirmacion de (tu |su )?cita|recordatorio de (tu |su )?cita|cita confirmada)/.test(txt)) {
    r = drop(r, [EMPLEO, CLIENTES, NOTICIAS, NOTIF, SIN]);
    r.push(RESERVAS);
  }
  if (/(prueba tecnica|prueba de seleccion|technical (test|assessment|challenge)|coding challenge|hackerrank|codility|evaluacion tecnica|smart talent)/.test(txt)) {
    r = drop(r, [PROYECTOS, EMPLEO, BOLETINES, SIN]);
    r.push(CARRERA);
  }
  if ((/(avianca|latam|wingo|jetsmart|vivaair|satena)/.test(d) || /(avianca|latam airlines|wingo)/.test(de)) && vende && !reservaReal) {
    r = drop(r, [RESERVAS, EVENTOS, BOLETINES, SIN]);
    r.push(MARKETING);
    if (papelera) r.push(PAPELERA);
  }
  if ((/(avianca|latam|wingo|jetsmart)/.test(d) || /(avianca|latam)/.test(de)) && reservaReal) {
    r = drop(r, [MARKETING, BOLETINES, SIN]);
    r.push(RESERVAS, EVENTOS);
  }
  if ((/(midatacredito|datacredito)/.test(de) || /(midatacredito|datacredito)/.test(d)
      || (/(opciones de credito|preaprob|tarjeta de credito|credito que necesitas)/.test(txt)
          && /(nequi|visa|mastercard|bancolombia|davivienda|caja social|daviplata)/.test(txt)))
      && !alertaReal) {
    r = drop(r, [REVISION, ALERTAS, BANCOS, SIN]);
    r.push(MARKETING);
  }
  if (/thousands of robots/.test(txt)) {
    r = drop(r, [FAMILIA, NOTICIAS, SIN]);
    r.push(REF);
  }
  if (/hq-newsletter/.test(de) || (/nasa\.gov/.test(d) && /(newsletter|boletin|hq-newsletter)/.test(txt))) {
    r = drop(r, [ENTIDADES]);
    r.push(BOLETINES);
  }
  if ((/(^|\.)medium\.|(^|\.)pyimagesearch\.|(^|\.)bitnami\./.test(d) || /(medium daily|pyimagesearch|bitnami)/.test(de)) && !vende) {
    r = drop(r, [MARKETING, NOTIF, PAPELERA, SIN]);
    r.push(BOLETINES);
  }
  if (r.some((x) => [PAGOS, FACTURAS, PEDIDOS, RESERVAS, RECUP].includes(x))
      || /(comprobante de pago|codigo de verificacion|verification code|\botp\b|restablec\w* (tu |su )?contrasena|reset (your )?password|password reset)/.test(txt)) {
    r = drop(r, [BOLETINES]);
  }
  if (/(pago (aprobado|exitoso|recibido)|payment (approved|successful|received)|transaccion aprobada)/.test(txt)) {
    r = drop(r, [NOTIF, SIN]);
    r.push(PAGOS);
  }
  if (/(tiquete|e-?ticket|boarding pass|tarjeta de embarque)/.test(txt) && reservaReal) {
    r = drop(r, [NOTIF, SIN]);
    r.push(RESERVAS);
  }
  if (/weforum\.org/.test(d) || /world economic forum/.test(de)) {
    r = drop(r, [FAMILIA]);
    if (!r.some((x) => !x.startsWith('01 ') && x !== PAPELERA)) r.push(WEBINARS);
  }
  if ((/sura/.test(d) || /\bsura\b/.test(de)) && vende) {
    r = drop(r, [SEGUROS, SIN]);
    r.push(MARKETING);
  }
  const ctx = r.some((x) => !x.startsWith('01 ') && ![SIN, PAPELERA, NOTIF].includes(x));
  if (!ctx) {
    if (/(vacante|estamos buscando|job alert|alerta de empleo|nueva oferta de empleo|postulacion|career opportunity)/.test(txt)) {
      r = drop(r, [SIN, NOTIF]);
      r.push(CARRERA);
    } else if (/(newsletter|boletin|digest|substack)/.test(txt) && !vende) {
      r = drop(r, [SIN, NOTIF]);
      r.push(BOLETINES);
    } else if (/(tu pedido|en camino|envio en camino|entregado|delivered|out for delivery|rappi|domicilio en camino)/.test(txt)) {
      r = drop(r, [SIN, NOTIF]);
      r.push(PEDIDOS);
    }
  }
  if (r.some((x) => !x.startsWith('01 ') && x !== SIN)) r = drop(r, [SIN]);
  return uniq(r);
}

function esther(email) {
  return /(vg-esther|videncia|\besther\b)/.test(norm(`${email.from_addr || ''} ${email.from_name || ''}`));
}

function aplicarEsther(email, labels, papelera = true) {
  if (!esther(email)) return uniq(labels || []);
  let r = drop(labels || [], [LECTURA, BOLETINES, SIN]);
  r.push(MARKETING);
  if (papelera) r.push(PAPELERA);
  return uniq(r);
}

module.exports = { aplicar, aplicarEsther, esther, norm };

if (require.main === module) {
  const casos = [
    [{ subject: 'Recordatorio de tu cita', from_addr: 'citas@mail.dentalsoft.example.test', body: 'odontologia' },
      [EMPLEO], [RESERVAS]],
    [{ subject: 'Prueba tecnica TCS', from_addr: 'seleccion@example.test' }, [PROYECTOS], [CARRERA]],
    [{ subject: 'Hasta 66% dcto. Compra tiquetes', from_addr: 'ofertas@mails.latam.example.test' },
      [RESERVAS, EVENTOS, MARKETING], [MARKETING, PAPELERA]],
    [{ subject: 'Tu vuelo: check-in y localizador ABC123', from_addr: 'noreply@avianca.example.test' },
      [NOTIF], [RESERVAS, EVENTOS]],
    [{ subject: 'Opciones de credito', from_addr: 'ofertas@mail.midatacredito.example.test' },
      [REVISION, BANCOS, MARKETING], [MARKETING]],
    [{ subject: 'There are thousands of robots...', from_addr: 'yo@example.test' },
      [FAMILIA, NOTICIAS, REF], [REF]],
    [{ subject: 'NASA HQ Newsletter', from_addr: 'hq-newsletter@nasa.example.test' },
      [ENTIDADES], [BOLETINES]],
    [{ subject: 'Medium Daily Digest', from_addr: 'noreply@medium.com.example.test', body: 'stories for you' },
      [MARKETING], [BOLETINES]],
    [{ subject: 'Comprobante de pago PSE', from_addr: 'banco@example.test' },
      [PAGOS, BOLETINES], [PAGOS]],
    [{ subject: 'Pago aprobado PayCash', from_addr: 'noreply@example.test' },
      [NOTIF], [PAGOS]],
    [{ subject: 'WEF Agenda', from_addr: 'intelligence@email.weforum.example.test' },
      [FAMILIA, WEBINARS], [WEBINARS]],
    [{ subject: '20% dcto en alianzas', from_addr: 'beneficios@sura.example.test' },
      [SEGUROS], [MARKETING]],
    [{ subject: 'Nueva vacante backend', from_addr: 'jobs@example.test' },
      [SIN], [CARRERA]],
  ];
  let fail = 0;
  for (const [email, entrada, esperado] of casos) {
    const got = aplicar(email, entrada);
    const ok = esperado.every((x) => got.includes(x)) && !got.includes(SIN);
    if (!ok) {
      fail++;
      console.log('FALLO', email.subject, got);
    }
  }
  const es = aplicarEsther({ from_addr: 'info@mail.vg-esther.example.test', from_name: 'Esther' }, [LECTURA]);
  if (!es.includes(MARKETING) || !es.includes(PAPELERA) || es.includes(LECTURA)) {
    fail++;
    console.log('FALLO esther', es);
  }
  if (fail) {
    console.log('fallos', fail);
    process.exit(1);
  }
  console.log('ok', casos.length + 1);
}
