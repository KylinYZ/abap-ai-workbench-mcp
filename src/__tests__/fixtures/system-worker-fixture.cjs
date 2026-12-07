if (process.env.TEST_WORKER_MODE === 'startup-error') {
  process.send({ type: 'startupError', message: 'fixture startup failure' });
} else {
  process.send({ type: 'ready' });
  process.on('message', request => {
    if (request.method === 'catalog') {
      process.send({ id: request.id, result: { tools: [] } });
    } else if (request.method === 'cancel') {
      process.send({ id: request.requestId, result: 'late result' });
    } else if (request.call.name === 'failBusiness') {
      process.send({ id: request.id, error: { code: -32000, message: 'fixture business failure' } });
    } else if (request.call.arguments.mode === 'exit') {
      process.exit(3);
    } else if (request.call.arguments.mode !== 'hang') {
      process.send({ id: request.id, result: 'fixture result' });
    }
  });
}
