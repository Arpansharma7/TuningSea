'use strict';
/* sample-data.js — SAMPLE content for screens whose backend does not exist
 * yet (Projects list, Evaluation, Library). These screens render this data
 * visibly badged "Sample" with disabled "Coming soon" controls; nothing in
 * here is presented as real, and no other module may invent data like it.
 */
window.TS_SAMPLE = {
  projects: [
    { id: 1, name: 'Customer Support Assistant', goal: 'Answer product questions using company knowledge.', model: 'Llama 3.1 8B', data: 'support-chats.jsonl', status: 'READY TO TRAIN', updated: '2 HOURS AGO' },
    { id: 2, name: 'Brand Voice Model', goal: 'Write concise launch copy in the company voice.', model: 'Qwen 2.5 7B', data: 'brand-library.csv', status: 'DATASET REVIEW', updated: '1 DAY AGO' },
    { id: 3, name: 'Research Extractor', goal: 'Extract structured facts from technical papers.', model: 'Mistral 7B', data: 'research-notes.jsonl', status: 'COMPLETE', updated: '3 DAYS AGO' },
  ],
  evaluation: {
    prompt: 'Write a concise reply to a customer asking whether they can export their trained adapter for local use.',
    baseResponse: 'Yes, you may be able to export the adapter depending on the software and model format you used. Check the documentation for compatibility details.',
    tunedResponse: 'Yes. Open Library, select the completed version, then choose Export adapter. TuningSea keeps the original model unchanged and shows the exact output location before export.',
    intentPct: 91,
    formatPct: 96,
    memorizationLabel: 'Low',
    memorizationPct: 18,
    memorizationCopy: 'No strong signs of copying training examples.',
  },
  library: {
    items: [
      { title: 'Research Extractor · Version 3', meta: 'Mistral 7B · LoRA adapter', size: 'Adapter · 164 MB', status: 'COMPLETE', statusCopy: 'Evaluated · stored locally', action: 'Export' },
      { title: 'Support Assistant · Version 1', meta: 'Llama 3.1 8B · memory-saving training', size: 'Recovery point · 4.2 GB', status: 'DATASET REVIEW', statusCopy: '', action: 'Evaluate' },
    ],
    chat: {
      title: 'Local chat · Research Extractor Version 3',
      greeting: 'Ready. Ask a question about your model or test a structured extraction.',
    },
    exportFormats: [
      { name: 'LoRA', copy: 'Use with the original base model' },
      { name: 'GGUF', copy: 'Use with compatible local apps' },
      { name: 'Ollama', copy: 'Run directly in Ollama' },
      { name: 'Safetensors', copy: 'Save a merged model file' },
      { name: 'Local API', copy: 'Connect another app on this computer' },
    ],
  },
};
