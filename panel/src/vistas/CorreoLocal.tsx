import { remoto } from '../api';
import { Cargando } from '../comunes';
import { DetalleCorreo } from './Correos';

// Visor /correo/<id> (#981): adonde llevan los informes, las guías y la clasificación en vez de Gmail u Outlook.
// /correo/sin-copia: el enlace de un informe antiguo a un correo del que mailhub no tiene copia.
export const RUTA_CORREO = /^\/correo\/([0-9]{1,18}|sin-copia)$/;

export function VistaCorreoLocal({ ruta, conCorreos, alNoAutorizado }: { ruta: string; conCorreos: boolean | null; alNoAutorizado: () => void }) {
  if (ruta === 'sin-copia') {
    const error = new URLSearchParams(window.location.search).has('error');
    return (
      <section className="tarjeta" aria-labelledby="t-sin-copia">
        <h2 id="t-sin-copia">{error ? 'No se pudo buscar la copia local' : 'Este correo no tiene copia en mailhub'}</h2>
        <p>
          {error
            ? 'El panel no pudo consultar la base de datos al abrir el informe. Vuelve a abrirlo desde la pestaña Informes dentro de un momento.'
            : 'El enlace del informe apuntaba a un correo del buzón que mailhub no guardó (por ejemplo, de otra cuenta o anterior al histórico). Aquí no hay nada que mostrar, y el panel nunca te lleva al proveedor.'}
        </p>
        <p>
          <a href="/">Ir al panel</a>
        </p>
      </section>
    );
  }
  if (conCorreos === null) return <Cargando />;
  if (!conCorreos) {
    return (
      <section className="tarjeta" aria-labelledby="t-solo-local">
        <h2 id="t-solo-local">Disponible solo en local</h2>
        <p>
          {remoto
            ? 'En el acceso remoto los correos no se muestran (PANEL_REMOTO_CORREOS=false). Ábrelo en el PC, en http://127.0.0.1:5680, con el mismo enlace.'
            : 'Los correos no se muestran en este acceso.'}
        </p>
        <p className="nota">Correo #{ruta}. No se ha pedido ningún dato del correo.</p>
      </section>
    );
  }
  return <DetalleCorreo id={Number(ruta)} alNoAutorizado={alNoAutorizado} />;
}
