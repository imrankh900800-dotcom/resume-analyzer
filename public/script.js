const dropZone = document.getElementById('dropZone');
const fileInput = document.getElementById('fileInput');
const fileNameLabel = document.getElementById('fileName');
const analyzeBtn = document.getElementById('analyzeBtn');
const resetBtn = document.getElementById('resetBtn');
const loading = document.getElementById('loading');
const statusBox = document.getElementById('statusBox');
const resumeText = document.getElementById('resumeText');
const results = document.getElementById('results');
const scoreCircle = document.getElementById('scoreCircle');
const scoreValue = document.getElementById('scoreValue');

const strengthsList = document.getElementById('strengthsList');
const weaknessesList = document.getElementById('weaknessesList');
const suggestionsList = document.getElementById('suggestionsList');

let selectedFile = null;

function setStatus(message, type = '') {
  statusBox.textContent = message;
  statusBox.className = `status-box ${type}`.trim();
}

function toggleLoading(isLoading) {
  loading.classList.toggle('hidden', !isLoading);
  analyzeBtn.disabled = isLoading;
}

function getScoreColor(score) {
  if (score >= 75) return 'var(--success)';
  if (score >= 50) return 'var(--warn)';
  return 'var(--danger)';
}

function renderList(container, items) {
  container.innerHTML = '';
  (items.length ? items : ['No items returned.']).forEach((item) => {
    const li = document.createElement('li');
    li.textContent = item;
    container.appendChild(li);
  });
}

function renderResults(analysis) {
  const score = Number(analysis.score) || 0;
  scoreValue.textContent = score;
  scoreCircle.style.borderColor = getScoreColor(score);

  renderList(strengthsList, analysis.strengths || []);
  renderList(weaknessesList, analysis.weaknesses || []);
  renderList(suggestionsList, analysis.suggestions || []);

  results.classList.remove('hidden');
}

function resetForm() {
  selectedFile = null;
  fileInput.value = '';
  fileNameLabel.textContent = '';
  resumeText.value = '';
  setStatus('Ready for a new analysis.', 'success');
  results.classList.add('hidden');
}

async function uploadFileAndExtractText(file) {
  const formData = new FormData();
  formData.append('resume', file);

  const response = await fetch('/upload', {
    method: 'POST',
    body: formData
  });

  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.message || 'Upload failed.');
  }

  return payload.text;
}

async function analyzeText(text) {
  const response = await fetch('/analyze', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text })
  });

  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.message || 'Analysis failed.');
  }

  return payload.analysis;
}

async function handleAnalyze() {
  try {
    toggleLoading(true);
    setStatus('');

    let textForAnalysis = resumeText.value.trim();

    if (selectedFile) {
      setStatus('Uploading and extracting text...', 'success');
      textForAnalysis = await uploadFileAndExtractText(selectedFile);
      resumeText.value = textForAnalysis;
      setStatus('File processed successfully. Running analysis...', 'success');
    }

    if (!textForAnalysis) {
      throw new Error('Please upload a file or paste resume text before analyzing.');
    }

    const analysis = await analyzeText(textForAnalysis);
    renderResults(analysis);
    setStatus('Analysis complete! Review your results below.', 'success');
  } catch (error) {
    setStatus(error.message || 'Something went wrong. Please try again.', 'error');
  } finally {
    toggleLoading(false);
  }
}

function setSelectedFile(file) {
  if (!file) return;

  const allowed = [
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ];

  if (!allowed.includes(file.type)) {
    setStatus('Invalid file type. Please upload a PDF or DOCX file.', 'error');
    return;
  }

  if (file.size > 5 * 1024 * 1024) {
    setStatus('File is too large. Max upload size is 5MB.', 'error');
    return;
  }

  selectedFile = file;
  fileNameLabel.textContent = `Selected file: ${file.name}`;
  setStatus('File ready for analysis.', 'success');
}

['dragenter', 'dragover'].forEach((eventName) => {
  dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    event.stopPropagation();
    dropZone.classList.add('drag-over');
  });
});

['dragleave', 'drop'].forEach((eventName) => {
  dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    event.stopPropagation();
    dropZone.classList.remove('drag-over');
  });
});

dropZone.addEventListener('drop', (event) => {
  const [file] = event.dataTransfer.files;
  setSelectedFile(file);
});

dropZone.addEventListener('click', () => fileInput.click());
dropZone.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    fileInput.click();
  }
});

fileInput.addEventListener('change', (event) => {
  const [file] = event.target.files;
  setSelectedFile(file);
});

analyzeBtn.addEventListener('click', handleAnalyze);
resetBtn.addEventListener('click', resetForm);
