class DemonMindProvider {
  id() {
    return 'demonmind-1.1-browser';
  }

  async callApi(prompt, context) {
    if (!process.env.DM_EVAL_ENDPOINT || !process.env.DM_EVAL_TOKEN) {
      return { error: 'Start the local browser runner with npm run eval.' };
    }
    try {
      const turns = context?.vars?.turnsJson ? JSON.parse(context.vars.turnsJson) : [prompt];
      const response = await fetch(process.env.DM_EVAL_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + process.env.DM_EVAL_TOKEN,
        },
        body: JSON.stringify({ turns }),
      });
      const result = await response.json();
      return response.ok ? result : { error: result.error || 'Evaluation request failed.' };
    } catch (error) {
      return { error: error.message };
    }
  }
}

module.exports = DemonMindProvider;
