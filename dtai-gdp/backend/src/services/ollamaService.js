// File: backend/src/services/ollamaService.js
// Conexión al modelo Qwen ejecutándose localmente vía Ollama.
// Cero APIs externas: toda inferencia ocurre en http://localhost:11434 (o el host configurado).
const axios = require('axios');
const config = require('../config/config');

const ollamaClient = axios.create({
  baseURL: config.ollama.baseUrl,
  timeout: config.ollama.timeoutMs
});

const formatDate = (date) => {
  if (!date) return 'sin fecha';
  const d = new Date(date);
  return isNaN(d.getTime()) ? String(date) : d.toLocaleDateString('es-MX');
};

// Bloque de contexto reutilizable con los datos reales del proyecto: es la única
// fuente de información que recibe Qwen, tanto para la sugerencia automática
// como para el chat interactivo. No incluye nada que no venga de la base de datos.
const buildProjectContextBlock = ({ project, breakdown, overdueTasks, pendingTasks, collaboratorLoads }) => {
  const overdueList = overdueTasks.length
    ? overdueTasks.map(t => `  - "${t.nombre}" (prioridad ${t.nivel_prioridad}, venció ${formatDate(t.fecha_vencimiento)}, asignada a ${t.asignado_a || 'nadie'})`).join('\n')
    : '  - Ninguna';

  const pendingList = pendingTasks.length
    ? pendingTasks.map(t => `  - "${t.nombre}" (prioridad ${t.nivel_prioridad}, estatus ${t.estatus}, asignada a ${t.asignado_a || 'nadie'})`).join('\n')
    : '  - Ninguna';

  const loadsList = collaboratorLoads.length
    ? collaboratorLoads.map(c => `  - ${c.nombre_completo}: ${c.carga} tarea(s) asignada(s)`).join('\n')
    : '  - Sin colaboradores asignados al proyecto';

  return `PROYECTO: "${project.nombre}"
Descripción: ${project.descripcion || 'Sin descripción'}
Administrador: ${project.administrador}

ÍNDICE DE RIESGO PONDERADO (IRP): ${(breakdown.irp * 100).toFixed(1)}% (clasificación: ${breakdown.classification})
Componentes del IRP:
  - Tareas vencidas: ${breakdown.tareasVencidas}/${breakdown.totalTareas} (${(breakdown.vencidasRatio * 100).toFixed(0)}%)
  - Tareas por vencer en 7 días: ${breakdown.tareasPorVencer}/${breakdown.totalTareas} (${(breakdown.porVencerRatio * 100).toFixed(0)}%)
  - Colaboradores sin tareas: ${breakdown.colaboradoresSinTareas}/${breakdown.totalColaboradores} (${(breakdown.colabSinTareasRatio * 100).toFixed(0)}%)
  - Factor de desequilibrio de carga: ${breakdown.factorDesequilibrio.toFixed(2)}

ENTREGABLES VENCIDOS:
${overdueList}

TAREAS PENDIENTES (no vencidas):
${pendingList}

COLABORADORES DEL PROYECTO Y SU CARGA ACTUAL:
${loadsList}`;
};

// Arma el prompt estructurado que se envía a Qwen con el historial de tareas,
// entregables vencidos, tareas pendientes y colaboradores con su carga actual.
const buildRedistributionPrompt = (context) => {
  return `Eres un asistente experto en gestión de proyectos para el sistema NEXOR. Analiza el siguiente proyecto en RIESGO ALTO y sugiere una redistribución de carga concreta y accionable entre los colaboradores disponibles.

${buildProjectContextBlock(context)}

INSTRUCCIONES:
Responde en español, en un máximo de 6-8 líneas, con una sugerencia CONCRETA de redistribución de carga entre los colaboradores listados (menciona nombres y qué tareas mover). Si un colaborador no tiene tareas, sugiere asignarle entregables vencidos o pendientes de los colaboradores sobrecargados. No repitas los datos que ya te di, ve directo a la recomendación.`;
};

// Bloque de contexto GENERAL de un proyecto para el chat de preguntas libres:
// integrantes con su rol, metadatos del proyecto, tareas (con fechas) y reuniones.
// A diferencia de buildProjectContextBlock (enfocado en riesgo/redistribución),
// este bloque sirve para responder cualquier pregunta sobre el proyecto.
const buildGeneralProjectBlock = ({ project, members, tasks, totalTasks, meetings, breakdown }) => {
  const membersList = members.length
    ? members.map(m => `  - ${m.nombre_completo} — ${m.rol} (${m.email})`).join('\n')
    : '  - Sin integrantes asignados';

  const tasksList = tasks.length
    ? tasks.map(t => `  - "${t.nombre}" [${t.estatus}, prioridad ${t.nivel_prioridad}] inicio: ${formatDate(t.fecha_inicio)} → vence: ${formatDate(t.fecha_vencimiento)} — asignada a ${t.asignado_a || 'nadie'}`).join('\n')
    : '  - Sin tareas registradas';
  const tasksNote = totalTasks > tasks.length
    ? `\n  (mostrando ${tasks.length} de ${totalTasks} tareas totales, priorizando las más próximas a vencer)`
    : '';

  const meetingsList = meetings.length
    ? meetings.map(r => `  - "${r.titulo}" — ${formatDate(r.fecha_hora_inicio)} a ${formatDate(r.fecha_hora_fin)} (${r.modo}, estatus: ${r.estatus})`).join('\n')
    : '  - Sin reuniones registradas';

  return `PROYECTO: "${project.nombre}" (#${project.id})
Estatus: ${project.estatus} | Tipo: ${project.tipo_proyecto || 'N/D'}
Programa: ${project.programa_nombre || 'N/D'} | Portafolio: ${project.portafolio_nombre || 'N/D'}
Administrador: ${project.administrador} (${project.administrador_email})
Fecha de creación: ${formatDate(project.fecha_creacion)}
Nivel de riesgo (IRP): ${breakdown.classification} (${(breakdown.irp * 100).toFixed(1)}%)
Descripción: ${project.descripcion || 'Sin descripción'}

INTEGRANTES DEL PROYECTO:
${membersList}

TAREAS DEL PROYECTO:${tasksNote}
${tasksList}

REUNIONES DEL PROYECTO:
${meetingsList}`;
};

// Máximo de caracteres del historial de conversación previo que se reenvía en cada
// pregunta nueva, para no exceder la ventana de contexto del modelo local.
const MAX_HISTORY_CHARS = 4000;

// Arma el prompt del chat interactivo: contexto real y completo del proyecto (siempre
// fresco, consultado en cada pregunta) + un extracto del historial de la conversación +
// la pregunta nueva del usuario. El modelo solo puede responder con base en estos datos.
const buildChatPrompt = ({ context, conversationMarkdown, userMessage }) => {
  const history = (conversationMarkdown || '').slice(-MAX_HISTORY_CHARS);

  return `Eres el asistente de IA de NEXOR. Respondes preguntas sobre el proyecto "${context.project.nombre}" (integrantes, fechas, tareas, reuniones, estado, riesgo, etc.) basándote ÚNICAMENTE en los datos reales que se listan abajo. Si te preguntan algo que no se puede responder con esta información (por ejemplo sobre otro proyecto), dilo claramente en vez de inventar datos.

${buildGeneralProjectBlock(context)}

HISTORIAL RECIENTE DE LA CONVERSACIÓN (formato Markdown):
${history || '(sin mensajes previos)'}

NUEVA PREGUNTA DEL USUARIO:
${userMessage}

INSTRUCCIONES:
Responde en español, de forma clara y concisa (máximo 8 líneas salvo que se pida una lista más larga explícitamente, por ejemplo listar integrantes o tareas). Basa tu respuesta solo en los datos del proyecto de arriba.`;
};

// Llama a Ollama (/api/generate) con el modelo Qwen configurado y retorna el texto de la sugerencia.
// No lanza excepción hacia arriba: en caso de fallo (Ollama apagado, timeout, etc.) retorna un mensaje
// de fallback para que el cron/endpoint que lo invoca nunca se caiga silenciosamente.
const generateRedistributionSuggestion = async (context) => {
  const prompt = buildRedistributionPrompt(context);

  try {
    const response = await ollamaClient.post('/api/generate', {
      model: config.ollama.model,
      prompt,
      stream: false,
      options: {
        temperature: 0.4
      }
    });

    const suggestion = response.data?.response?.trim();
    if (!suggestion) {
      throw new Error('Respuesta vacía de Ollama');
    }
    return suggestion;
  } catch (error) {
    const reason = error.code === 'ECONNREFUSED'
      ? 'Ollama no está disponible en ' + config.ollama.baseUrl + ' (¿está corriendo "ollama serve"?)'
      : error.message;
    console.error('[OllamaService] Error generando sugerencia de IA:', reason);
    return `No fue posible generar la sugerencia automática de IA (${reason}). Recalcula el riesgo del proyecto una vez que el servicio local de Ollama esté disponible.`;
  }
};

// Llama a Ollama (/api/generate) para el chat interactivo. A diferencia de
// generateRedistributionSuggestion, aquí SÍ se propaga el error hacia arriba:
// en un chat en vivo es mejor mostrarle al usuario que algo falló que guardar
// un mensaje falso en la transcripción como si fuera una respuesta real de la IA.
const chatAboutProject = async ({ project, breakdown, members, tasks, totalTasks, meetings, conversationMarkdown, userMessage }) => {
  const prompt = buildChatPrompt({
    context: { project, breakdown, members, tasks, totalTasks, meetings },
    conversationMarkdown,
    userMessage
  });

  const response = await ollamaClient.post('/api/generate', {
    model: config.ollama.model,
    prompt,
    stream: false,
    options: {
      temperature: 0.3
    }
  });

  const answer = response.data?.response?.trim();
  if (!answer) {
    throw new Error('Respuesta vacía de Ollama');
  }
  return answer;
};

module.exports = {
  generateRedistributionSuggestion,
  chatAboutProject,
  buildRedistributionPrompt,
  buildChatPrompt,
  buildGeneralProjectBlock
};
