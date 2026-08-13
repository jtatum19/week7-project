export const SKILLS = [
  'hvac-install',
  'hvac-service',
  'refrigeration',
  'electrical',
  'plumbing',
  'gas-line',
  'controls',
  'duct-cleaning',
  'water-heater',
  'generator',
];

export const JOB_TYPES = [
  'Maintenance',
  'Repair',
  'Installation',
  'Inspection',
  'Emergency',
  'Warranty',
  'Estimate visit',
];

export const JOB_STATUSES = [
  'unscheduled',
  'scheduled',
  'dispatched',
  'en_route',
  'in_progress',
  'on_hold',
  'completed',
  'invoiced',
  'cancelled',
];

export const ESTIMATE_STATUSES = ['draft', 'sent', 'approved', 'declined', 'expired'];
export const INVOICE_STATUSES = ['draft', 'sent', 'partial', 'paid', 'overdue', 'void'];
export const PRIORITIES = ['emergency', 'high', 'normal', 'low'];
export const PAYMENT_METHODS = ['card', 'ach', 'check', 'cash', 'financing', 'other'];

export const ARRIVAL_WINDOWS = [
  { id: 'morning', label: '8:00 AM – 12:00 PM', startMinutes: 480, endMinutes: 720 },
  { id: 'afternoon', label: '12:00 PM – 4:00 PM', startMinutes: 720, endMinutes: 960 },
  { id: 'evening', label: '4:00 PM – 7:00 PM', startMinutes: 960, endMinutes: 1140 },
  { id: 'anytime', label: 'Anytime 8:00 AM – 5:00 PM', startMinutes: 480, endMinutes: 1020 },
];

export const defaultSettings = () => ({
  company: {
    name: 'Lone Star Mechanical',
    trade: 'HVAC & Plumbing',
    email: 'service@lonestarmech.example',
    phone: '(512) 555-0142',
    website: 'https://lonestarmech.example',
    license: 'TACLA-0084221C',
    address: {
      line1: '4400 Burnet Road',
      city: 'Austin',
      state: 'TX',
      postalCode: '78756',
    },
    // Dispatch origin: routes start and end at the shop unless a tech has a
    // home-start arrangement.
    location: { lat: 30.3186, lng: -97.7395 },
    appUrl: 'http://localhost:3000',
  },
  business: {
    timezone: 'America/Chicago',
    dayStart: '08:00',
    dayEnd: '17:00',
    workDays: [1, 2, 3, 4, 5],
    defaultJobMinutes: 90,
    driveBufferMinutes: 10,
  },
  billing: {
    taxRate: 8.25,
    currency: 'USD',
    paymentTermsDays: 15,
    invoiceFooter: 'Thank you for your business. Payment is due within 15 days of the invoice date.',
    estimateValidDays: 30,
    depositPercent: 25,
    lateFeePercent: 1.5,
  },
  email: {
    transport: 'outbox',
    fromAddress: 'service@lonestarmech.example',
    fromName: 'Lone Star Mechanical',
    replyTo: 'service@lonestarmech.example',
    webhookUrl: '',
    webhookAuthHeader: '',
    dailySendLimit: 2000,
    suppressionList: [],
    suppressionLog: [],
  },
  automations: {
    'appointment-reminder': true,
    'on-the-way': true,
    'review-request': true,
    'invoice-reminder': true,
    'estimate-followup': true,
    'agreement-due': true,
  },
  skills: SKILLS,
  jobTypes: JOB_TYPES,
  leadSources: ['Google', 'Referral', 'Repeat customer', 'Yard sign', 'Facebook', 'Home Advisor', 'Truck wrap'],
});
