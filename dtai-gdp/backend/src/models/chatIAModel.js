// File: backend/src/models/chatIAModel.js
// Persistencia de conversaciones con la IA local (Ollama/Qwen) sobre un proyecto.
// Cada conversación es UN documento Markdown completo (contenido_markdown),
// identificado por un UUID, único por par (id_proyecto, id_usuario).
const { executeQuery } = require('../config/database');

// Máximo de tareas incluidas en el contexto del chat, para no exceder la ventana
// del modelo local en proyectos con muchas tareas. Prioriza las más próximas a vencer.
const MAX_TASKS_IN_CONTEXT = 40;

// Contexto amplio de un proyecto para el chat de preguntas libres (integrantes,
// fechas, tareas, reuniones, estado general) — a diferencia de getProjectRiskContext
// (riskModel.js), que solo trae lo necesario para la sugerencia de redistribución.
const getProjectChatContext = async (projectId) => {
  const projectQuery = `
    SELECT p.id, p.nombre, p.descripcion, p.estatus, p.fecha_creacion,
           p.nivel_riesgo, p.irp_score, p.id_administrador,
           tp.nombre_tipo as tipo_proyecto,
           pr.nombre as programa_nombre,
           port.nombre as portafolio_nombre,
           CONCAT(u.nombre, ' ', u.apellido) as administrador,
           u.email as administrador_email
    FROM Proyectos p
    LEFT JOIN Tipos_Proyecto tp ON p.id_tipo_proyecto = tp.id
    LEFT JOIN Programas pr ON p.id_programa = pr.id
    LEFT JOIN Portafolios port ON pr.id_portafolio = port.id
    JOIN Usuarios u ON p.id_administrador = u.id
    WHERE p.id = ?
  `;

  const membersQuery = `
    SELECT u.id, CONCAT(u.nombre, ' ', u.apellido) as nombre_completo, u.email, r.nombre_rol as rol
    FROM Proyecto_Usuarios pu
    JOIN Usuarios u ON pu.id_usuario = u.id
    JOIN Roles r ON pu.id_rol_proyecto = r.id
    WHERE pu.id_proyecto = ?
    ORDER BY r.nombre_rol, u.nombre
  `;

  const tasksQuery = `
    SELECT t.nombre, t.estatus, t.nivel_prioridad, t.fecha_inicio, t.fecha_vencimiento,
           CONCAT(u.nombre, ' ', u.apellido) as asignado_a
    FROM Tareas t
    LEFT JOIN Usuarios u ON t.id_usuario_asignado = u.id
    WHERE t.id_proyecto = ?
    ORDER BY (t.estatus = 'Completada') ASC, t.fecha_vencimiento ASC
    LIMIT ${MAX_TASKS_IN_CONTEXT}
  `;

  const taskCountQuery = `SELECT COUNT(*) as total FROM Tareas WHERE id_proyecto = ?`;

  const meetingsQuery = `
    SELECT titulo, fecha_hora_inicio, fecha_hora_fin, modo, ubicacion, estatus
    FROM Reuniones
    WHERE id_proyecto = ?
    ORDER BY fecha_hora_inicio DESC
    LIMIT 15
  `;

  const [projectRows, members, tasks, taskCountRows, meetings] = await Promise.all([
    executeQuery(projectQuery, [projectId]),
    executeQuery(membersQuery, [projectId]),
    executeQuery(tasksQuery, [projectId]),
    executeQuery(taskCountQuery, [projectId]),
    executeQuery(meetingsQuery, [projectId])
  ]);

  return {
    project: projectRows[0] || null,
    members,
    tasks,
    totalTasks: Number(taskCountRows[0]?.total || 0),
    meetings
  };
};

const getConversation = async (projectId, userId) => {
  const query = `
    SELECT id, id_proyecto, id_usuario, contenido_markdown, fecha_creacion, fecha_actualizacion
    FROM conversaciones_ia
    WHERE id_proyecto = ? AND id_usuario = ?
  `;
  const result = await executeQuery(query, [projectId, userId]);
  return result[0] || null;
};

const createConversation = async (id, projectId, userId, contenidoMarkdown) => {
  const query = `
    INSERT INTO conversaciones_ia (id, id_proyecto, id_usuario, contenido_markdown)
    VALUES (?, ?, ?, ?)
  `;
  return await executeQuery(query, [id, projectId, userId, contenidoMarkdown]);
};

const appendToConversation = async (id, markdownChunk) => {
  const query = `
    UPDATE conversaciones_ia
    SET contenido_markdown = CONCAT(contenido_markdown, ?)
    WHERE id = ?
  `;
  return await executeQuery(query, [markdownChunk, id]);
};

module.exports = {
  getConversation,
  createConversation,
  appendToConversation,
  getProjectChatContext
};
