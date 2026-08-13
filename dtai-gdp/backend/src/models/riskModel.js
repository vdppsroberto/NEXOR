// File: backend/src/models/riskModel.js
// Acceso a datos para el cálculo del Índice de Riesgo Ponderado (IRP).
const { executeQuery } = require('../config/database');

// Estadísticas de tareas del proyecto necesarias para el IRP:
// total, vencidas (no completadas y fecha_vencimiento < ahora),
// por vencer en los próximos 7 días (no completadas).
const getProjectTaskStats = async (projectId) => {
  const query = `
    SELECT
      COUNT(*) as total,
      SUM(CASE WHEN estatus != 'Completada' AND fecha_vencimiento < NOW() THEN 1 ELSE 0 END) as vencidas,
      SUM(CASE WHEN estatus != 'Completada' AND fecha_vencimiento BETWEEN NOW() AND DATE_ADD(NOW(), INTERVAL 7 DAY) THEN 1 ELSE 0 END) as porVencer
    FROM Tareas
    WHERE id_proyecto = ?
  `;
  const result = await executeQuery(query, [projectId]);
  const row = result[0] || {};
  return {
    total: Number(row.total || 0),
    vencidas: Number(row.vencidas || 0),
    porVencer: Number(row.porVencer || 0)
  };
};

// Carga de tareas (todas, sin filtrar por estatus) por cada colaborador
// (rol de proyecto = 'Colaborador') asignado al proyecto. Incluye colaboradores
// con carga = 0 (necesarios para "colaboradores sin tareas" y el factor de desequilibrio).
const getProjectCollaboratorLoads = async (projectId) => {
  const query = `
    SELECT
      u.id,
      CONCAT(u.nombre, ' ', u.apellido) as nombre_completo,
      COUNT(t.id) as carga
    FROM Proyecto_Usuarios pu
    JOIN Usuarios u ON pu.id_usuario = u.id
    JOIN Roles r ON pu.id_rol_proyecto = r.id
    LEFT JOIN Tareas t ON t.id_proyecto = pu.id_proyecto AND t.id_usuario_asignado = u.id
    WHERE pu.id_proyecto = ? AND r.nombre_rol = 'Colaborador'
    GROUP BY u.id, u.nombre, u.apellido
  `;
  return await executeQuery(query, [projectId]);
};

// Contexto completo del proyecto para construir el prompt de la IA cuando el IRP es alto/crítico.
const getProjectRiskContext = async (projectId) => {
  const projectQuery = `
    SELECT p.id, p.nombre, p.descripcion, p.estatus, p.id_administrador,
           CONCAT(u.nombre, ' ', u.apellido) as administrador
    FROM Proyectos p
    JOIN Usuarios u ON p.id_administrador = u.id
    WHERE p.id = ?
  `;
  const overdueQuery = `
    SELECT t.nombre, t.nivel_prioridad, t.fecha_vencimiento,
           CONCAT(u.nombre, ' ', u.apellido) as asignado_a
    FROM Tareas t
    LEFT JOIN Usuarios u ON t.id_usuario_asignado = u.id
    WHERE t.id_proyecto = ? AND t.estatus != 'Completada' AND t.fecha_vencimiento < NOW()
    ORDER BY t.fecha_vencimiento ASC
  `;
  const pendingQuery = `
    SELECT t.nombre, t.nivel_prioridad, t.estatus, t.fecha_vencimiento,
           CONCAT(u.nombre, ' ', u.apellido) as asignado_a
    FROM Tareas t
    LEFT JOIN Usuarios u ON t.id_usuario_asignado = u.id
    WHERE t.id_proyecto = ? AND t.estatus != 'Completada'
      AND (t.fecha_vencimiento IS NULL OR t.fecha_vencimiento >= NOW())
    ORDER BY t.fecha_vencimiento ASC
  `;

  const [projectRows, overdueTasks, pendingTasks, collaboratorLoads] = await Promise.all([
    executeQuery(projectQuery, [projectId]),
    executeQuery(overdueQuery, [projectId]),
    executeQuery(pendingQuery, [projectId]),
    getProjectCollaboratorLoads(projectId)
  ]);

  return {
    project: projectRows[0] || null,
    overdueTasks,
    pendingTasks,
    collaboratorLoads
  };
};

// Persiste el resultado del cálculo del IRP en el proyecto.
// Si se generó una nueva sugerencia de IA, actualiza también su texto y fecha.
const saveProjectRiskResult = async (projectId, { nivelRiesgo, irpScore, sugerenciaIA }) => {
  if (sugerenciaIA !== undefined) {
    const query = `
      UPDATE Proyectos
      SET nivel_riesgo = ?, irp_score = ?, sugerencia_ia = ?, fecha_sugerencia_ia = NOW(), fecha_ultimo_calculo_riesgo = NOW()
      WHERE id = ?
    `;
    return await executeQuery(query, [nivelRiesgo, irpScore, sugerenciaIA, projectId]);
  }

  // Sin nueva sugerencia: si el riesgo ya no es alto/crítico, limpiamos la sugerencia anterior.
  const query = `
    UPDATE Proyectos
    SET nivel_riesgo = ?, irp_score = ?, sugerencia_ia = NULL, fecha_sugerencia_ia = NULL, fecha_ultimo_calculo_riesgo = NOW()
    WHERE id = ?
  `;
  return await executeQuery(query, [nivelRiesgo, irpScore, projectId]);
};

// IDs de proyectos activos (opcionalmente filtrados por administrador) para el recálculo masivo.
const getActiveProjectIds = async (adminId = null) => {
  let query = `SELECT id FROM Proyectos WHERE estatus = 'Activo'`;
  const params = [];
  if (adminId) {
    query += ' AND id_administrador = ?';
    params.push(adminId);
  }
  return await executeQuery(query, params);
};

module.exports = {
  getProjectTaskStats,
  getProjectCollaboratorLoads,
  getProjectRiskContext,
  saveProjectRiskResult,
  getActiveProjectIds
};
