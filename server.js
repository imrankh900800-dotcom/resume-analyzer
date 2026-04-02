const path = require('path');
const express = require('express');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const dotenv = require('dotenv');

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;
const MAX_FILE_SIZE = 5 * 1024 * 1024;

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

const allowedMimeTypes = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
]);

const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    if (allowedMimeTypes.has(file.mimetype)) {
      cb(null, true);
      return;
    }

    cb(new Error('Invalid file type. Only PDF and DOCX files are allowed.'));
  }
});

function getErrorResponse(status, message) {
  return { status, message };
}

function parseResponseJson(rawText) {
  const normalized = rawText.trim();
  try {
    return JSON.parse(normalized);
  } catch {
    const firstBrace = normalized.indexOf('{');
    const lastBrace = normalized.lastIndexOf('}');

    if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
      const sliced = normalized.slice(firstBrace, lastBrace + 1);
      return JSON.parse(sliced);
    }

    throw new Error('Model returned invalid JSON.');
  }
}

function clampScore(score) {
  if (!Number.isFinite(score)) return 0;
  return Math.min(100, Math.max(0, Math.round(score)));
}

function normalizeAnalysis(data) {
  if (!data || typeof data !== 'object') {
    throw new Error('Invalid analysis payload.');
  }

  return {
    score: clampScore(Number(data.score)),
    strengths: Array.isArray(data.strengths) ? data.strengths.map(String).filter(Boolean) : [],
    weaknesses: Array.isArray(data.weaknesses) ? data.weaknesses.map(String).filter(Boolean) : [],
    suggestions: Array.isArray(data.suggestions) ? data.suggestions.map(String).filter(Boolean) : []
  };
}

function getAtsHeuristicScore(text) {
  const lower = text.toLowerCase();

  let points = 0;

  const sectionChecks = [
    /experience|work history|employment/,
    /education|university|college|degree/,
    /skills|technical skills|core competencies/,
    /projects|portfolio/,
    /certifications?|licenses?/
  ];

  points += sectionChecks.filter((regex) => regex.test(lower)).length * 10;

  const actionVerbMatches = (lower.match(/\b(led|built|developed|improved|optimized|managed|launched|increased|designed|implemented)\b/g) || []).length;
  points += Math.min(actionVerbMatches, 8) * 3;

  const metricMatches = (lower.match(/\b\d+(%|\+|k|m|x|yrs?|years?)\b/g) || []).length;
  points += Math.min(metricMatches, 10) * 3;

  const lengthPenalty = text.length < 600 ? -10 : 0;
  const contactBonus = /@|linkedin|github|phone|\+\d/.test(lower) ? 8 : 0;

  const total = points + lengthPenalty + contactBonus;
  return Math.min(100, Math.max(0, total));
}

async function analyzeResumeText(text) {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY is not set. Please add it to your environment variables.');
  }

  const prompt = `Analyze the following resume and return ONLY JSON in this format:\n{\n  "score": number (0-100),\n  "strengths": string[],\n  "weaknesses": string[],\n  "suggestions": string[]\n}\nNo markdown, no explanation, no extra keys.\n\nResume:\n${text}`;

  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: 'gpt-5-nano',
      input: prompt,
      max_output_tokens: 600,
      text: {
        format: {
          type: 'json_schema',
          name: 'resume_analysis',
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              score: { type: 'number', minimum: 0, maximum: 100 },
              strengths: { type: 'array', items: { type: 'string' } },
              weaknesses: { type: 'array', items: { type: 'string' } },
              suggestions: { type: 'array', items: { type: 'string' } }
            },
            required: ['score', 'strengths', 'weaknesses', 'suggestions']
          },
          strict: true
        }
      }
    })
  });

  if (!response.ok) {
    const details = await response.text();
    throw new Error(`OpenAI API error (${response.status}): ${details}`);
  }

  const data = await response.json();

  const outputText =
    data.output_text ||
    data.output?.[0]?.content?.find((item) => item.type === 'output_text')?.text ||
    '';

  if (!outputText) {
    throw new Error('Received empty response from OpenAI.');
  }

  const parsed = normalizeAnalysis(parseResponseJson(outputText));
  const atsHeuristic = getAtsHeuristicScore(text);

  return {
    ...parsed,
    score: clampScore(Math.round((parsed.score * 0.8) + (atsHeuristic * 0.2)))
  };
}

app.post('/upload', upload.single('resume'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json(getErrorResponse(400, 'No file uploaded.'));
    }

    let extractedText = '';

    if (req.file.mimetype === 'application/pdf') {
      const parsedPdf = await pdfParse(req.file.buffer);
      extractedText = parsedPdf.text || '';
    } else if (req.file.mimetype === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
      const parsedDocx = await mammoth.extractRawText({ buffer: req.file.buffer });
      extractedText = parsedDocx.value || '';
    }

    if (!extractedText.trim()) {
      return res.status(422).json(getErrorResponse(422, 'Could not extract text from the uploaded file.'));
    }

    return res.json({
      status: 200,
      message: 'File uploaded successfully.',
      filename: req.file.originalname,
      text: extractedText
    });
  } catch (error) {
    return res.status(500).json(getErrorResponse(500, error.message || 'File upload failed.'));
  }
});

app.post('/analyze', async (req, res) => {
  try {
    const { text } = req.body;

    if (!text || typeof text !== 'string' || !text.trim()) {
      return res.status(400).json(getErrorResponse(400, 'Resume text is required for analysis.'));
    }

    const analysis = await analyzeResumeText(text.trim());

    return res.status(200).json({ status: 200, analysis });
  } catch (error) {
    return res.status(500).json(getErrorResponse(500, error.message || 'Analysis failed.'));
  }
});

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json(getErrorResponse(413, 'File too large. Maximum allowed size is 5MB.'));
    }

    return res.status(400).json(getErrorResponse(400, err.message));
  }

  if (err.message && err.message.includes('Invalid file type')) {
    return res.status(415).json(getErrorResponse(415, err.message));
  }

  return res.status(500).json(getErrorResponse(500, 'Unexpected server error.'));
});

app.listen(PORT, () => {
  console.log(`Resume Analyzer server running at http://localhost:${PORT}`);
});
