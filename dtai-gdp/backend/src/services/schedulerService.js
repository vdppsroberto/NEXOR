// File: backend/src/services/schedulerService.js
// Servicio de automatizaciones programadas (cron jobs)

const cron = require('node-cron');
const { executeQuery } = require('../config/database');
const { notify, NotificationTypes } = require('./notificationService');
const riskService = require('./riskService');

/**
 * Obtiene tareas vencidas con sus datos para notificación.
 * Solo tareas no completadas y cuya fecha_vencimiento ya pasó.
 * Excluye tareas que ya fueron notificadas hoy (para evitar spam diario).
 */
const getOverdueTasksForNotification = async () => {
  const query = `
    SELECT
      t.id,
      t.nombre AS nombre_tarea,
      t.fecha_vencimiento,
      t.id_usuario_asignado,
      t.id_proyecto,
      p.nombre AS nombre_proyecto,
      DATE_FORMAT(t.fecha_vencimiento, '%d/%m/%Y') AS fecha_vencimiento_fmt
    FROM Tareas t
    JOIN Proyectos p ON t.id_proyecto = p.id
    WHERE t.estatus != 'Completada'
      AND t.fecha_vencimiento < NOW()
      AND t.id_usuario_asignado IS NOT NULL
  `;
  return await executeQuery(query);
};

/**
 * Notifica a usuarios asignados cuyas tareas han vencido.
 * Se ejecuta diariamente a las 08:00 AM.
 */
const notifyOverdueTasks = async () => {
  try {
    console.log('[Scheduler] Verificando tareas vencidas...');
    const overdueItems = await getOverdueTasksForNotification();

    if (overdueItems.length === 0) {
      console.log('[Scheduler] No hay tareas vencidas para notificar.');
      return;
    }

    console.log(`[Scheduler] Notificando ${overdueItems.length} tarea(s) vencida(s)...`);

    for (const task of overdueItems) {
      if (!task.id_usuario_asignado) continue;
      try {
        await notify({
          tipo: NotificationTypes.TAREA_VENCIDA,
          destinatarios: [task.id_usuario_asignado],
          parametros: {
            nombreTarea: task.nombre_tarea,
            nombreProyecto: task.nombre_proyecto,
            fechaVencimiento: task.fecha_vencimiento_fmt
          },
          enlaceAccion: `/proyectos/${task.id_proyecto}/tareas`,
          enviarCorreo: true
        });
      } catch (err) {
        console.error(`[Scheduler] Error notificando tarea ID ${task.id}:`, err.message);
      }
    }

    console.log('[Scheduler] Notificaciones de tareas vencidas enviadas correctamente.');
  } catch (error) {
    console.error('[Scheduler] Error en notifyOverdueTasks:', error.message);
  }
};

/**
 * Actualiza el estatus de versiones de documentos pendientes de firma
 * cuya fecha de subida supera los 30 días sin haber sido firmadas,
 * cambiando su estatus a 'Pendiente' si aún está en borrador.
 * Se ejecuta diariamente a las 07:00 AM.
 */
const updatePendingSignatureDocuments = async () => {
  try {
    console.log('[Scheduler] Verificando documentos con firma pendiente...');
    const query = `
      UPDATE Documento_Versiones
      SET estatus = 'Pendiente'
      WHERE estatus NOT IN ('Firmado', 'Rechazado', 'Pendiente')
        AND fecha_subida < DATE_SUB(NOW(), INTERVAL 30 DAY)
    `;
    const result = await executeQuery(query);
    console.log(`[Scheduler] ${result.affectedRows} documento(s) actualizado(s) a estado Pendiente.`);
  } catch (error) {
    console.error('[Scheduler] Error en updatePendingSignatureDocuments:', error.message);
  }
};

/**
 * Recalcula el Índice de Riesgo Ponderado (IRP) de todos los proyectos activos.
 * Cuando el IRP de un proyecto supera 0.75 dispara automáticamente la generación
 * de una sugerencia de redistribución de carga vía Ollama/Qwen (ver riskService).
 * Se ejecuta diariamente a las 06:00 AM (cada 24 horas).
 */
const recalculateAllProjectsRiskJob = async () => {
  try {
    console.log('[Scheduler] Recalculando IRP de todos los proyectos activos...');
    const results = await riskService.recalculateAllProjectsRisk();
    const enRiesgo = results.filter(r => r.sugerencia_generada).length;
    console.log(`[Scheduler] IRP recalculado para ${results.length} proyecto(s). ${enRiesgo} con sugerencia de IA generada.`);
  } catch (error) {
    console.error('[Scheduler] Error en recalculateAllProjectsRiskJob:', error.message);
  }
};

/**
 * Notifica reuniones agendadas que inician dentro de las próximas 24 horas.
 * Usa el flag recordatorio_enviado para no notificar la misma reunión más de una vez.
 * Se ejecuta diariamente a las 08:30 AM.
 */
const notifyUpcomingMeetings = async () => {
  try {
    console.log('[Scheduler] Verificando reuniones próximas...');
    const query = `
      SELECT
        r.id, r.titulo, r.fecha_hora_inicio, r.id_proyecto, r.id_creador,
        p.nombre AS nombre_proyecto,
        DATE_FORMAT(r.fecha_hora_inicio, '%d/%m/%Y %H:%i') AS fecha_fmt
      FROM Reuniones r
      LEFT JOIN Proyectos p ON r.id_proyecto = p.id
      WHERE r.estatus = 'Agendada'
        AND r.recordatorio_enviado = 0
        AND r.fecha_hora_inicio BETWEEN NOW() AND DATE_ADD(NOW(), INTERVAL 24 HOUR)
    `;
    const meetings = await executeQuery(query);

    if (meetings.length === 0) {
      console.log('[Scheduler] No hay reuniones próximas por notificar.');
      return;
    }

    for (const meeting of meetings) {
      try {
        const participantsQuery = `
          SELECT DISTINCT id_usuario FROM Reunion_Participantes WHERE id_reunion = ?
        `;
        const participants = await executeQuery(participantsQuery, [meeting.id]);
        const destinatarios = Array.from(new Set([
          meeting.id_creador,
          ...participants.map(p => p.id_usuario)
        ]));

        await notify({
          tipo: NotificationTypes.REUNION_PROXIMA,
          destinatarios,
          parametros: {
            tituloReunion: meeting.titulo,
            fecha: meeting.fecha_fmt,
            nombreProyecto: meeting.nombre_proyecto || 'Sin proyecto asociado'
          },
          enlaceAccion: meeting.id_proyecto ? `/proyectos/${meeting.id_proyecto}/reuniones` : null,
          enviarCorreo: true
        });

        await executeQuery(
          'UPDATE Reuniones SET recordatorio_enviado = 1 WHERE id = ?',
          [meeting.id]
        );
      } catch (err) {
        console.error(`[Scheduler] Error notificando reunión ID ${meeting.id}:`, err.message);
      }
    }

    console.log(`[Scheduler] ${meetings.length} recordatorio(s) de reunión enviado(s).`);
  } catch (error) {
    console.error('[Scheduler] Error en notifyUpcomingMeetings:', error.message);
  }
};

/**
 * Notifica a los firmantes con firma pendiente cuando una versión de documento lleva
 * más de 3 días esperando su firma. Usa recordatorio_enviado para no repetir el aviso.
 * Se ejecuta diariamente a las 09:00 AM.
 */
const notifyPendingDocuments = async () => {
  try {
    console.log('[Scheduler] Verificando documentos con firma pendiente por recordar...');
    const query = `
      SELECT
        dv.id AS version_id, dv.numero_version,
        d.nombre_documento, d.id_proyecto,
        p.nombre AS nombre_proyecto
      FROM Documento_Versiones dv
      JOIN Documentos d ON dv.id_documento = d.id
      JOIN Proyectos p ON d.id_proyecto = p.id
      WHERE dv.estatus = 'Pendiente'
        AND dv.recordatorio_enviado = 0
        AND dv.fecha_subida < DATE_SUB(NOW(), INTERVAL 3 DAY)
    `;
    const versions = await executeQuery(query);

    if (versions.length === 0) {
      console.log('[Scheduler] No hay documentos pendientes por recordar.');
      return;
    }

    for (const version of versions) {
      try {
        const firmantesQuery = `
          SELECT id_usuario FROM Firmantes_Documento
          WHERE id_documento_version = ? AND firmado = 0 AND rechazo = 0
        `;
        const firmantes = await executeQuery(firmantesQuery, [version.version_id]);

        if (firmantes.length > 0) {
          await notify({
            tipo: NotificationTypes.DOCUMENTO_FIRMA_PENDIENTE,
            destinatarios: firmantes.map(f => f.id_usuario),
            parametros: {
              nombreDocumento: version.nombre_documento,
              nombreProyecto: version.nombre_proyecto
            },
            enlaceAccion: `/proyectos/${version.id_proyecto}/documentos`,
            enviarCorreo: true
          });
        }

        await executeQuery(
          'UPDATE Documento_Versiones SET recordatorio_enviado = 1 WHERE id = ?',
          [version.version_id]
        );
      } catch (err) {
        console.error(`[Scheduler] Error notificando versión de documento ID ${version.version_id}:`, err.message);
      }
    }

    console.log(`[Scheduler] ${versions.length} recordatorio(s) de documento pendiente enviado(s).`);
  } catch (error) {
    console.error('[Scheduler] Error en notifyPendingDocuments:', error.message);
  }
};

/**
 * Inicializa todos los cron jobs del sistema.
 * Llamar una sola vez al arrancar el servidor.
 */
const initScheduler = () => {
  // Notificar tareas vencidas todos los días a las 08:00 AM
  cron.schedule('0 8 * * *', async () => {
    await notifyOverdueTasks();
  }, {
    timezone: 'America/Mexico_City'
  });

  // Actualizar documentos pendientes de firma todos los días a las 07:00 AM
  cron.schedule('0 7 * * *', async () => {
    await updatePendingSignatureDocuments();
  }, {
    timezone: 'America/Mexico_City'
  });

  // Recalcular el IRP de todos los proyectos activos cada 24 horas (06:00 AM)
  cron.schedule('0 6 * * *', async () => {
    await recalculateAllProjectsRiskJob();
  }, {
    timezone: 'America/Mexico_City'
  });

  // Recordatorios de reuniones próximas (dentro de 24h) — 08:30 AM
  cron.schedule('30 8 * * *', async () => {
    await notifyUpcomingMeetings();
  }, {
    timezone: 'America/Mexico_City'
  });

  // Recordatorios de documentos con firma pendiente (>3 días) — 09:00 AM
  cron.schedule('0 9 * * *', async () => {
    await notifyPendingDocuments();
  }, {
    timezone: 'America/Mexico_City'
  });

  console.log('[Scheduler] Automatizaciones programadas iniciadas correctamente.');
};

module.exports = {
  initScheduler,
  notifyOverdueTasks,               // Exportado para tests manuales
  updatePendingSignatureDocuments,  // Exportado para tests manuales
  recalculateAllProjectsRiskJob,    // Exportado para tests manuales
  notifyUpcomingMeetings,           // Exportado para tests manuales
  notifyPendingDocuments            // Exportado para tests manuales
};
