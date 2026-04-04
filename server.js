const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const dotenv = require('dotenv');

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;
const MAX_FILE_SIZE = 5 * 1024 * 1024;
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'resumes.json');

const allowedMimeTypes = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    if (!allowedMimeTypes.has(file.mimetype)) {
      cb(new Error('Invalid file type. Only PDF and DOCX files are allowed.'));
      return;
    }

    cb(null, true);
  }
});

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

function getErrorResponse(status, message) {
  return { status, message };
}

function clampScore(score) {
  if (!Number.isFinite(score)) return 0;
  return Math.max(0, Math.min(100, Math.round(score)));
}

function parseResponseJson(rawText) {
  const normalized = String(rawText || '').trim();
  if (!normalized) {
    throw new Error('Model returned empty output.');
  }

  try {
    return JSON.parse(normalized);
  } catch {
    const start = normalized.indexOf('{');
    const end = normalized.lastIndexOf('}');
    if (start !== -1 && end !== -1 && end > start) {
      return JSON.parse(normalized.slice(start, end + 1));
    }
    throw new Error('Model returned invalid JSON.');
  }
}

function ensureArrayStrings(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item).trim()).filter(Boolean);
}

function buildKeywordList(text) {
  const stopwords = new Set([
    'and', 'the', 'for', 'with', 'from', 'that', 'this', 'have', 'has', 'are', 'was', 'were', 'will',
    'your', 'you', 'our', 'but', 'not', 'into', 'than', 'then', 'their', 'them', 'they', 'about', 'across',
    'responsible', 'experience', 'resume', 'work', 'using', 'used', 'ability', 'required', 'preferred'
  ]);

  const words = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9+.#\s-]/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 2 && !stopwords.has(word));

  const counts = new Map();
  words.forEach((word) => counts.set(word, (counts.get(word) || 0) + 1));
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([word]) => word);
}

function getAtsHeuristicDetails(text, jobDescription = '') {
  const lower = String(text || '').toLowerCase();
  const jdLower = String(jobDescription || '').toLowerCase();

  const sectionChecks = [
    /experience|work history|employment/,
    /education|university|college|degree/,
    /skills|technical skills|core competencies/,
    /projects|portfolio/,
    /certifications?|licenses?/,
    /summary|profile|objective/
  ];

  const sectionsFound = sectionChecks.filter((regex) => regex.test(lower)).length;
  const sectionScore = clampScore((sectionsFound / sectionChecks.length) * 100);

  const actionVerbMatches = (lower.match(/\b(led|built|developed|improved|optimized|managed|launched|increased|designed|implemented|reduced|generated|automated)\b/g) || []).length;
  const metricMatches = (lower.match(/\b\d+(%|\+|k|m|x|yrs?|years?|months?)\b/g) || []).length;

  const impactScore = clampScore(Math.min(100, actionVerbMatches * 6 + metricMatches * 8));

  const hasContact = /@|linkedin|github|phone|\+\d/.test(lower);
  const lengthScore = text.length > 500 && text.length < 7000 ? 100 : text.length >= 350 ? 70 : 40;
  const formattingScore = clampScore((hasContact ? 35 : 15) + (sectionsFound * 10) + (lengthScore * 0.35));

  let keywordScore = 0;
  let missingKeywords = [];

  if (jdLower.trim()) {
    const jdKeywords = buildKeywordList(jdLower).slice(0, 25);
    const matched = jdKeywords.filter((keyword) => lower.includes(keyword));
    keywordScore = jdKeywords.length ? clampScore((matched.length / jdKeywords.length) * 100) : 0;
    missingKeywords = jdKeywords.filter((keyword) => !lower.includes(keyword)).slice(0, 12);
  } else {
    const genericKeywords = ['leadership', 'analysis', 'communication', 'collaboration', 'strategy'];
    const matched = genericKeywords.filter((keyword) => lower.includes(keyword));
    keywordScore = clampScore((matched.length / genericKeywords.length) * 100);
  }

  const atsScore = clampScore(sectionScore * 0.35 + keywordScore * 0.3 + impactScore * 0.2 + formattingScore * 0.15);

  return {
    atsScore,
    keywordScore,
    impactScore,
    formattingScore,
    missingKeywords
  };
}

async function callOpenAI({ input, schema, maxTokens = 1000 }) {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY is not set.');
  }

  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: 'gpt-5-nano',
      input,
      max_output_tokens: maxTokens,
      text: {
        format: {
          type: 'json_schema',
          name: schema.name,
          strict: true,
          schema: schema.definition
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

  return parseResponseJson(outputText);
}

async function getAIAnalysis(resumeText, jobDescription) {
  const prompt = `You are an expert ATS resume reviewer.
Return JSON only.
Analyze this resume and provide detailed but concise feedback.
Resume:\n${resumeText}\n\nJob Description (optional):\n${jobDescription || 'N/A'}`;

  const schema = {
    name: 'resume_analysis',
    definition: {
      type: 'object',
      additionalProperties: false,
      properties: {
        score: { type: 'number', minimum: 0, maximum: 100 },
        strengths: { type: 'array', items: { type: 'string' } },
        weaknesses: { type: 'array', items: { type: 'string' } },
        suggestions: { type: 'array', items: { type: 'string' } },
        jobMatchPercent: { type: 'number', minimum: 0, maximum: 100 },
        jobMatchSuggestions: { type: 'array', items: { type: 'string' } }
      },
      required: ['score', 'strengths', 'weaknesses', 'suggestions', 'jobMatchPercent', 'jobMatchSuggestions']
    }
  };

  return callOpenAI({ input: prompt, schema, maxTokens: 1200 });
}

async function getAIBuildResume(payload) {
  const prompt = `Create premium resume content for this candidate.
Candidate details: ${JSON.stringify(payload)}
Return JSON only. Bullet points must be specific, quantified, and industry language-rich.`;
  const schema = {
    name: 'resume_builder',
    definition: {
      type: 'object',
      additionalProperties: false,
      properties: {
        professionalSummary: { type: 'string' },
        bulletPoints: { type: 'array', items: { type: 'string' } },
        enhancedResume: { type: 'string' }
      },
      required: ['professionalSummary', 'bulletPoints', 'enhancedResume']
    }
  };

  return callOpenAI({ input: prompt, schema, maxTokens: 1400 });
}

async function ensureStore() {
  await fs.promises.mkdir(DATA_DIR, { recursive: true });
  try {
    await fs.promises.access(DATA_FILE, fs.constants.F_OK);
  } catch {
    await fs.promises.writeFile(DATA_FILE, JSON.stringify({ resumes: [] }, null, 2));
  }
}

async function readStore() {
  await ensureStore();
  const raw = await fs.promises.readFile(DATA_FILE, 'utf8');
  const parsed = JSON.parse(raw || '{"resumes":[]}');
  if (!Array.isArray(parsed.resumes)) parsed.resumes = [];
  return parsed;
}

async function writeStore(store) {
  await ensureStore();
  await fs.promises.writeFile(DATA_FILE, JSON.stringify(store, null, 2));
}

async function saveResumeRecord(record) {
  const store = await readStore();
  store.resumes.unshift(record);
  await writeStore(store);
}

app.post('/upload', upload.single('resume'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json(getErrorResponse(400, 'No file uploaded. Use field name "resume".'));
    }

    let text = '';
    if (req.file.mimetype === 'application/pdf') {
      const parsed = await pdfParse(req.file.buffer);
      text = parsed.text || '';
    } else if (req.file.mimetype === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
      const parsed = await mammoth.extractRawText({ buffer: req.file.buffer });
      text = parsed.value || '';
    }

    if (!text.trim()) {
      return res.status(422).json(getErrorResponse(422, 'Text extraction failed. The file appears empty or unreadable.'));
    }

    return res.json({
      status: 200,
      message: 'Upload successful.',
      filename: req.file.originalname,
      text
    });
  } catch (error) {
    return res.status(500).json(getErrorResponse(500, error.message || 'Upload failed.'));
  }
});

app.post('/analyze', async (req, res) => {
  try {
    const { text, jobDescription = '', userId = 'guest', isPremium = false, template = 'Modern' } = req.body;
    if (!text || typeof text !== 'string' || !text.trim()) {
      return res.status(400).json(getErrorResponse(400, 'Resume text is required.'));
    }

    const ai = await getAIAnalysis(text, jobDescription);
    const heuristics = getAtsHeuristicDetails(text, jobDescription);

    const combinedScore = clampScore((Number(ai.score) * 0.65) + (heuristics.atsScore * 0.35));
    const jobMatchPercent = jobDescription.trim()
      ? clampScore((Number(ai.jobMatchPercent) * 0.7) + (heuristics.keywordScore * 0.3))
      : 0;

    const analysis = {
      score: combinedScore,
      strengths: ensureArrayStrings(ai.strengths),
      weaknesses: ensureArrayStrings(ai.weaknesses),
      suggestions: ensureArrayStrings(ai.suggestions),
      scoreBreakdown: {
        atsScore: heuristics.atsScore,
        keywordScore: heuristics.keywordScore,
        impactScore: heuristics.impactScore,
        formattingScore: heuristics.formattingScore
      },
      jobMatch: {
        matchPercent: jobMatchPercent,
        missingKeywords: heuristics.missingKeywords,
        suggestions: ensureArrayStrings(ai.jobMatchSuggestions)
      }
    };

    const record = {
      id: crypto.randomUUID(),
      userId,
      isPremium: Boolean(isPremium),
      template,
      createdAt: new Date().toISOString(),
      resumeText: text,
      jobDescription,
      analysis
    };

    await saveResumeRecord(record);

    return res.status(200).json({ status: 200, analysis, resumeId: record.id });
  } catch (error) {
    return res.status(500).json(getErrorResponse(500, error.message || 'Analysis failed.'));
  }
});

app.post('/builder/generate', async (req, res) => {
  try {
    const { name, role, experience, industry, skills, isPremium = false } = req.body;
    if (!name || !role || !experience || !industry || !skills) {
      return res.status(400).json(getErrorResponse(400, 'name, role, experience, industry, and skills are required.'));
    }

    if (!isPremium) {
      return res.status(403).json(getErrorResponse(403, 'Upgrade required for full AI resume generation.'));
    }

    const result = await getAIBuildResume({ name, role, experience, industry, skills });
    return res.status(200).json({ status: 200, content: result });
  } catch (error) {
    return res.status(500).json(getErrorResponse(500, error.message || 'Resume generation failed.'));
  }
});

app.post('/builder/enhance', async (req, res) => {
  try {
    const { resumeText, role, industry, isPremium = false } = req.body;
    if (!resumeText || !role || !industry) {
      return res.status(400).json(getErrorResponse(400, 'resumeText, role, and industry are required.'));
    }

    if (!isPremium) {
      return res.status(403).json(getErrorResponse(403, 'Upgrade required for Enhance Resume with AI.'));
    }

    const result = await getAIBuildResume({ role, industry, rawResumeText: resumeText });
    return res.status(200).json({ status: 200, content: result });
  } catch (error) {
    return res.status(500).json(getErrorResponse(500, error.message || 'Enhancement failed.'));
  }
});

app.get('/resumes/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    const store = await readStore();
    const resumes = store.resumes.filter((entry) => entry.userId === userId).slice(0, 30);
    return res.status(200).json({ status: 200, resumes });
  } catch (error) {
    return res.status(500).json(getErrorResponse(500, 'Failed to load saved resumes.'));
  }
});

app.get('/resume/:id', async (req, res) => {
  try {
    const store = await readStore();
    const resume = store.resumes.find((entry) => entry.id === req.params.id);
    if (!resume) {
      return res.status(404).json(getErrorResponse(404, 'Resume not found.'));
    }
    return res.status(200).json({ status: 200, resume });
  } catch {
    return res.status(500).json(getErrorResponse(500, 'Failed to open resume.'));
  }
});

app.get('/download/:id', async (req, res) => {
  try {
    const { premium } = req.query;
    if (premium !== 'true') {
      return res.status(403).json(getErrorResponse(403, 'Upgrade to download.'));
    }

    const store = await readStore();
    const resume = store.resumes.find((entry) => entry.id === req.params.id);
    if (!resume) {
      return res.status(404).json(getErrorResponse(404, 'Resume not found.'));
    }

    const report = {
      generatedAt: new Date().toISOString(),
      score: resume.analysis.score,
      scoreBreakdown: resume.analysis.scoreBreakdown,
      strengths: resume.analysis.strengths,
      weaknesses: resume.analysis.weaknesses,
      suggestions: resume.analysis.suggestions,
      jobMatch: resume.analysis.jobMatch
    };

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="resume-report-${resume.id}.json"`);
    return res.status(200).send(JSON.stringify(report, null, 2));
  } catch {
    return res.status(500).json(getErrorResponse(500, 'Download failed.'));
  }
});

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json(getErrorResponse(413, 'File too large. Maximum allowed size is 5MB.'));
  }

  if (err && err.message?.includes('Invalid file type')) {
    return res.status(415).json(getErrorResponse(415, err.message));
  }

  return res.status(500).json(getErrorResponse(500, 'Unexpected server error.'));
});

app.listen(PORT, () => {
  console.log(`Resume Analyzer running on http://localhost:${PORT}`);
});
