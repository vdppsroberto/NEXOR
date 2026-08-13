// File: backend/src/controllers/chatIAController.js
// Chat interactivo con la IA local (Ollama/Qwen) sobre cualquier proyecto: integrantes,
// fechas, tareas, reuniones y estado general. Disponible para todos los proyectos del
// administrador (la sugerencia automática de redistribución, en cambio, sigue reservada
// a proyectos con IRP > umbral — ver riskService.recalculateProjectRisk).
const { v4: uuidv4 } = require('uuid');
const { getProjectById } = require('../models/projectModel');
const riskService = require('../services/riskService');
const ollamaService = require('../services/ollamaService');
const chatIAModel = require('../models/chatIAModel');
const config = require('../config/config');
const { AppError } = require('../utils/errorHandler');

const formatFecha = (date) => new Date(date).toLocaleString('es-MX');

// Construye el encabezado inicial del documento Markdown de una conversación nueva.
const buildConversationHeader = ({ id, project, user, breakdown }) => {
  return `# Conversación con IA — ${project.nombre}
- **ID de conversación:** ${id}
- **Proyecto:** #${project.id} — ${project.nombre}
- **Usuario:** ${user.nombre} ${user.apellido} (${user.email})
- **IRP al iniciar:** ${(breakdown.irp * 100).toFixed(1)}% (${breakdown.classification})
- **Iniciada:** ${formatFecha(new Date())}

---
`;
};

const buildExchangeBlock = ({ userMessage, answer }) => {
  const now = formatFecha(new Date());
  return `
### 🧑 Usuario — ${now}
${userMessage}

### 🤖 Qwen — ${now}
${answer}

---
`;
};

// Verifica que el proyecto exista y pertenezca al usuario (si es Administrador), y
// obtiene el contexto amplio del proyecto (integrantes, tareas, reuniones) + el IRP
// fresco (informativo, ya no se usa como filtro de acceso al chat).
const loadChatContext = async (projectId, user) => {
  const project = await getProjectById(projectId, user.id, user.rol);
  if (!project) {
    throw new AppError('Proyecto no encontrado', 404);
  }

  const [breakdown, context] = await Promise.all([
    riskService.calculateIRP(projectId),
    chatIAModel.getProjectChatContext(projectId)
  ]);

  if (!context.project) {
    throw new AppError('Proyecto no encontrado', 404);
  }

  return { ...context, breakdown };
};

// Obtener la conversación existente del usuario para un proyecto (o vacía si no hay).
const getConversationController = async (req, res, next) => {
  try {
    const { id } = req.params;
    const conversation = await chatIAModel.getConversation(id, req.user.id);

    res.status(200).json({
      success: true,
      message: conversation ? 'Conversación obtenida exitosamente' : 'Sin conversación previa',
      data: conversation || null
    });
  } catch (error) {
    next(error);
  }
};

// Enviar un mensaje nuevo al chat de IA del proyecto.
const sendMessageController = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { mensaje } = req.body;

    if (!mensaje || !mensaje.trim()) {
      return next(new AppError('El mensaje no puede estar vacío', 400));
    }

    const context = await loadChatContext(id, req.user);

    let conversation = await chatIAModel.getConversation(id, req.user.id);

    const answer = await ollamaService.chatAboutProject({
      ...context,
      conversationMarkdown: conversation?.contenido_markdown || '',
      userMessage: mensaje.trim()
    });

    const exchangeBlock = buildExchangeBlock({ userMessage: mensaje.trim(), answer });

    if (!conversation) {
      const newId = uuidv4();
      const header = buildConversationHeader({ id: newId, project: context.project, user: req.user, breakdown: context.breakdown });
      await chatIAModel.createConversation(newId, id, req.user.id, header + exchangeBlock);
      conversation = await chatIAModel.getConversation(id, req.user.id);
    } else {
      await chatIAModel.appendToConversation(conversation.id, exchangeBlock);
      conversation = await chatIAModel.getConversation(id, req.user.id);
    }

    res.status(200).json({
      success: true,
      message: 'Respuesta generada exitosamente',
      data: {
        id: conversation.id,
        contenido_markdown: conversation.contenido_markdown,
        respuesta: answer
      }
    });
  } catch (error) {
    if (error.response || error.code) {
      // Error viniendo de axios/Ollama (timeout, ECONNREFUSED, etc.)
      const reason = error.code === 'ECONNREFUSED'
        ? `Ollama no está disponible en ${config.ollama.baseUrl}. Verifica que "ollama serve" esté corriendo.`
        : error.message;
      return next(new AppError(`No fue posible generar una respuesta de la IA: ${reason}`, 502));
    }
    next(error);
  }
};

module.exports = {
  getConversationController,
  sendMessageController
};
