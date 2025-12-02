const fs = require('fs').promises;
const path = require('path');
const emailjs = require('@emailjs/nodejs'); // EmailJS Node.js SDK

// Load configuration
const CONFIG = {
  emailjsServiceId: process.env.EMAILJS_SERVICE_ID,
  emailjsTemplateId: process.env.EMAILJS_TEMPLATE_ID,
  emailjsPublicKey: process.env.EMAILJS_PUBLIC_KEY,
  destinationEmail: process.env.DESTINATION_EMAIL || 'hr@company.lu',
  requiredSkills: (process.env.REQUIRED_SKILLS || 'linux,ansible,security').split(',').map(s => s.trim()),
  cvContent: process.env.CV_CONTENT || '',
  maxPerDay: parseInt(process.env.MAX_APPLICATIONS_PER_DAY) || 5,
  searchRoles: ['system administrator', 'system engineer', 'soc analyst', 'network engineer', 'devops engineer'],
  locationPref: 'any' // 'any', 'remote', 'luxembourg'
};

// File paths
const JOBS_FILE = path.join(__dirname, '../jobs/jobs.json');
const APPLICATIONS_FILE = path.join(__dirname, '../applications/applications.json');

// ==================================================================
// STORAGE FUNCTIONS
// ==================================================================
async function loadJobs() {
  try {
    const data = await fs.readFile(JOBS_FILE, 'utf8');
    return JSON.parse(data);
  } catch {
    return [];
  }
}

async function saveJobs(jobs) {
  await fs.writeFile(JOBS_FILE, JSON.stringify(jobs, null, 2));
}

async function loadApplications() {
  try {
    const data = await fs.readFile(APPLICATIONS_FILE, 'utf8');
    return JSON.parse(data);
  } catch {
    return [];
  }
}

async function saveApplications(apps) {
  await fs.writeFile(APPLICATIONS_FILE, JSON.stringify(apps, null, 2));
}

// ==================================================================
// JOB SCRAPING
// ==================================================================
async function scrapeJobs() {
  console.log('🤖 Starting automated scrape...');
  
  let allJobs = [];
  
  // 1. Try Arbeitnow API (most reliable)
  try {
    const response = await fetch('https://www.arbeitnow.com/api/job-board-api?limit=100');
    const data = await response.json();
    const jobs = parseArbeitnow(data);
    allJobs = [...allJobs, ...jobs];
    console.log(`✅ Arbeitnow: ${jobs.length} jobs`);
  } catch (error) {
    console.log(`❌ Arbeitnow failed: ${error.message}`);
  }
  
  // 2. Try GraphQL Jobs API
  try {
    const query = `{ jobs { id title company { name } locationNames description applyUrl tags { name } postedAt } }`;
    const response = await fetch('https://api.graphql.jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query })
    });
    const data = await response.json();
    const jobs = parseGraphQLJobs(data);
    allJobs = [...allJobs, ...jobs];
    console.log(`✅ GraphQL Jobs: ${jobs.length} jobs`);
  } catch (error) {
    console.log(`❌ GraphQL Jobs failed: ${error.message}`);
  }
  
  // 3. Use preloaded backup jobs
  if (allJobs.length === 0) {
    console.log('⚠️  No jobs scraped, using backup data...');
    allJobs = PRELOADED_JOBS;
  }
  
  // Deduplicate
  const existingJobs = await loadJobs();
  const uniqueJobs = allJobs.filter(job => 
    !existingJobs.some(ej => ej.url === job.url)
  );
  
  console.log(`🎯 Found ${uniqueJobs.length} new unique jobs`);
  
  const combined = [...existingJobs, ...uniqueJobs];
  await saveJobs(combined);
  
  return uniqueJobs;
}

function parseArbeitnow(data) {
  const jobs = [];
  const jobList = data.data || [];
  
  jobList.forEach(job => {
    const title = job.title || '';
    const location = job.location || '';
    const isLuxembourg = location.toLowerCase().includes('luxembourg') || location.toLowerCase().includes('remote');
    
    if (isLuxembourg && matchesRole(title)) {
      jobs.push({
        id: `arbeitnow-${job.slug || Date.now()}`,
        title: title,
        company: job.company_name || 'Unknown',
        location: location,
        remote: job.remote || location.toLowerCase().includes('remote'),
        contract: true,
        description: job.description || '',
        url: job.url || '',
        source: 'Arbeitnow API',
        publishedDate: new Date(job.created_at * 1000).toISOString(),
        skills: extractSkills(title + ' ' + job.description)
      });
    }
  });
  
  return jobs;
}

function parseGraphQLJobs(data) {
  const jobs = [];
  const jobList = data.data?.jobs || [];
  
  jobList.forEach(job => {
    const title = job.title || '';
    const location = job.locationNames || '';
    const isLuxembourg = location.toLowerCase().includes('luxembourg') || location.toLowerCase().includes('remote') || !location;
    
    if (isLuxembourg && matchesRole(title)) {
      jobs.push({
        id: `graphql-${job.id}`,
        title: title,
        company: job.company?.name || 'Unknown',
        location: location || 'Remote',
        remote: location.toLowerCase().includes('remote') || !location,
        contract: true,
        description: job.description || '',
        url: job.applyUrl || '',
        source: 'GraphQL Jobs',
        publishedDate: job.postedAt,
        skills: job.tags?.map(t => t.name) || []
      });
    }
  });
  
  return jobs;
}

function matchesRole(title) {
  const lowerTitle = title.toLowerCase();
  return CONFIG.searchRoles.some(role => lowerTitle.includes(role)) ||
         (lowerTitle.includes('admin') && lowerTitle.includes('system')) ||
         (lowerTitle.includes('engineer') && (lowerTitle.includes('system') || lowerTitle.includes('devops') || lowerTitle.includes('infrastructure'))) ||
         (lowerTitle.includes('security') && lowerTitle.includes('analyst'));
}

function extractSkills(text) {
  const skillKeywords = [
    'linux', 'windows', 'vmware', 'azure', 'aws', 'ansible', 'python', 'bash', 
    'security', 'firewall', 'network', 'docker', 'kubernetes', 'terraform', 'powershell',
    'sccm', 'active directory', 'cisco', 'citrix', 'splunk', 'siem', 'soc', 'vpn'
  ];
  const found = skillKeywords.filter(skill => (text || '').toLowerCase().includes(skill));
  return [...new Set(found)];
}

// ==================================================================
// AUTO-APPLICATION LOGIC
// ==================================================================
async function autoApply() {
  console.log('🤖 Evaluating jobs for auto-application...');
  
  const jobs = await loadJobs();
  const applications = await loadApplications();
  
  // Get today's applications
  const today = new Date().toDateString();
  let todayCount = applications.filter(a => new Date(a.date).toDateString() === today).length;
  
  if (todayCount >= CONFIG.maxPerDay) {
    console.log(`🚫 Daily limit reached: ${todayCount}/${CONFIG.maxPerDay}`);
    return [];
  }
  
  const availableSlots = CONFIG.maxPerDay - todayCount;
  console.log(`📊 Available application slots today: ${availableSlots}`);
  
  // Filter matching jobs
  const matchingJobs = jobs.filter(job => {
    // Check if already applied
    if (applications.some(a => a.url === job.url)) return false;
    
    // Location filter
    if (CONFIG.locationPref === 'remote' && !job.remote) return false;
    if (CONFIG.locationPref === 'luxembourg' && !job.location.toLowerCase().includes('luxembourg')) return false;
    
    // Skills matching (job must have at least 3 required skills)
    const jobSkills = job.skills || [];
    const matchingSkills = CONFIG.requiredSkills.filter(skill => jobSkills.includes(skill));
    if (CONFIG.requiredSkills.length > 0 && matchingSkills.length < 3) return false;
    
    return true;
  });
  
  console.log(`🎯 Found ${matchingJobs.length} jobs matching criteria`);
  
  // Apply to top N jobs
  const jobsToApply = matchingJobs.slice(0, availableSlots);
  const results = [];
  
  for (const job of jobsToApply) {
    const success = await applyToJob(job);
    if (success) {
      results.push(job);
      todayCount++;
      // Wait 2 minutes between applications
      console.log('⏳ Waiting 2 minutes before next application...');
      await sleep(120000);
    }
  }
  
  return results;
}

async function applyToJob(job) {
  console.log(`📧 Applying to: ${job.title} at ${job.company}...`);
  
  const message = `AUTOMATED APPLICATION - Luxembourg IT Jobs System

Position: ${job.title}
Company: ${job.company}
Location: ${job.location}
Remote: ${job.remote ? 'Yes' : 'No'}
Skills: ${job.skills.join(', ')}

Dear Hiring Manager,

I am writing to express my interest in the ${job.title} position.

My qualifications:
${CONFIG.cvContent.substring(0, 1500)}...

Job URL: ${job.url}

Best regards,
[Your Name]
[Contact Info]`;

  // Send via EmailJS
  try {
    emailjs.init(CONFIG.emailjsPublicKey);
    
    const templateParams = {
      subject: `Application: ${job.title} - Freelance System Administrator`,
      message: message,
      to_email: CONFIG.destinationEmail,
      company: job.company,
      job_title: job.title
    };

    await emailjs.send(CONFIG.emailjsServiceId, CONFIG.emailjsTemplateId, templateParams);
    console.log(`✅ Email sent successfully`);
    
    // Save application record
    const applications = await loadApplications();
    applications.push({
      id: Date.now(),
      title: job.title,
      company: job.company,
      url: job.url,
      date: new Date().toISOString(),
      autoApplied: true,
      skills: job.skills
    });
    await saveApplications(applications);
    
    return true;
  } catch (error) {
    console.log(`❌ Failed to send email: ${error.message}`);
    return false;
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ==================================================================
// PRELOADED JOBS (Backup data)
// ==================================================================
const PRELOADED_JOBS = [
  {
    id: "backup-001",
    title: "Linux System Administrator",
    company: "Luxembourg Financial Corp",
    location: "Luxembourg City",
    remote: true,
    contract: true,
    description: "Manage Linux servers and cloud infrastructure...",
    url: "https://example.com/job/1",
    source: "Backup",
    publishedDate: new Date().toISOString(),
    skills: ["linux", "ansible", "aws", "docker"]
  },
  {
    id: "backup-002",
    title: "SOC Analyst Level 2",
    company: "CyberSec Luxembourg",
    location: "Esch-sur-Alzette",
    remote: false,
    contract: true,
    description: "Monitor security events and respond to incidents...",
    url: "https://example.com/job/2",
    source: "Backup",
    publishedDate: new Date().toISOString(),
    skills: ["security", "siem", "splunk", "incident response"]
  }
];

// ==================================================================
// MAIN EXECUTION
// ==================================================================
(async () => {
  console.log('🤖 Luxembourg IT Jobs Auto-Apply Starting...');
  
  try {
    // 1. Scrape new jobs
    const newJobs = await scrapeJobs();
    console.log(`📊 Scraped ${newJobs.length} new jobs`);
    
    // 2. Auto-apply to matching jobs
    const appliedJobs = await autoApply();
    console.log(`🎯 Successfully applied to ${appliedJobs.length} jobs`);
    
    // 3. Update stats
    console.log('✅ Auto-apply cycle complete');
    process.exit(0);
  } catch (error) {
    console.error('❌ Fatal error:', error);
    process.exit(1);
  }
})();
