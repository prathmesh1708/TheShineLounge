import React, { useState } from 'react';
import {
  CreditCard,
  ShieldCheck,
  RefreshCw,
  AlertTriangle,
  CheckCircle2,
  User,
  Car,
  Clock,
  Sparkles,
  Trash2,
  Pencil,
  AlertCircle,
  Phone,
  Mail,
  Calendar,
  DollarSign
} from 'lucide-react';
import { useAdmin } from '../common/context/AdminContext';
import DataTable from '../common/components/DataTable';
import AdminModal from '../common/components/AdminModal';
import { parseFlexibleDate } from '../../common/utils/membershipUtils';
import PineLabsPaymentModal from '../../common/components/PineLabsPaymentModal';

const POPULAR_PLANS = [
  'Monthly Unlimited Wash',
  'Annual VIP Pass',
  'Gold Wash Pass',
  'Silver Wash Pass',
  'Monthly 4-Wash Pass',
  'Premium Detailing Pass'
];

const STATUS_OPTIONS = [
  'Active',
  'Queued',
  'Expiring Soon',
  'Expired',
  'Suspended'
];

// The card option's label, spelled the same here, in the API and on the bill.
const PINE_LABS = 'Pine Labs';

// UPI and Card are recorded as selected; only Pine Labs goes to the terminal.
const RENEW_PAYMENT_MODES = ['Cash', 'UPI', 'Card', PINE_LABS];

const PAYMENT_MODES = [
  'Cash',
  'UPI',
  'Credit Card',
  'Debit Card',
  'Net Banking',
  'Wallet'
];

export default function ManageMembershipsPage() {
  const {
    memberships,
    updateMembership,
    updateMembershipStatus,
    renewMembership,
    logMembershipWash,
    deleteMembership,
    vehicles: registryVehicles,
    bookings: allBookings,
    fetchVehiclesList
  } = useAdmin();

  React.useEffect(() => { if (fetchVehiclesList) fetchVehiclesList(); }, []);

  const plateKey = (p) => String(p || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const vehicleImageFor = (member) => {
    const key = plateKey(member?.vehicleNo || (Array.isArray(member?.boundVehicles) ? member.boundVehicles[0] : ''));
    if (!key) return '';
    const fromRegistry = (registryVehicles || []).find(v => plateKey(v.plateNumber) === key)?.imageUrl;
    if (fromRegistry) return fromRegistry;
    // Fall back to the photo saved on the sale itself.
    for (const b of allBookings || []) {
      const hit = (b.vehicles || []).find(x => x && x.imageUrl && plateKey(x.plateNumber) === key);
      if (hit) return hit.imageUrl;
    }
    return '';
  };

  // Plate -> vehicle details from the registry, so a pass shows (and matches on)
  // the car it was actually sold for rather than the generic 'Car' placeholder.
  const vehicleByPlate = React.useMemo(() => {
    const map = new Map();
    // Sale-embedded vehicles first; the registry overwrites them where it knows better.
    for (const b of allBookings || []) {
      for (const v of b.vehicles || []) {
        const key = plateKey(v?.plateNumber);
        if (key && !map.has(key)) {
          map.set(key, { brand: v.brand || '', model: v.model || '', category: v.category || '' });
        }
      }
    }
    for (const v of registryVehicles || []) {
      const key = plateKey(v?.plateNumber);
      if (!key) continue;
      map.set(key, { brand: v.brand || '', model: v.model || '', category: v.category || '' });
    }
    return map;
  }, [registryVehicles, allBookings]);

  // 'Car' is the fallback the derivation writes when a sale carried no vehicle
  // type. Treating it as a real model would make a search for "car" match
  // everything, so it is dropped here.
  const realModel = (value) => {
    const text = String(value || '').trim();
    return text.toLowerCase() === 'car' ? '' : text;
  };

  const enrichedMemberships = React.useMemo(() => {
    return (memberships || []).map(member => {
      const plates = [
        member?.vehicleNo,
        ...(Array.isArray(member?.boundVehicles) ? member.boundVehicles : [])
      ].filter(Boolean);
      const details = plates.map(p => vehicleByPlate.get(plateKey(p))).find(Boolean) || {};
      const vehicleBrand = details.brand || '';
      const vehicleModel = realModel(details.model) || realModel(member?.vehicleModel) || '';
      // One flat string so the table's search covers plate, brand and model at once.
      const vehicleSearch = [...plates, vehicleBrand, vehicleModel, details.category]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return { ...member, vehicleBrand, vehicleModel, vehicleSearch };
    });
  }, [memberships, vehicleByPlate]);

  const [selectedMember, setSelectedMember] = useState(null);

  // A pass is "renewed" once the same customer/service/vehicle holds a pass
  // ending later. Without this the old row kept saying Expired with a Renew
  // button, so staff renewed it again.
  const renewedIds = React.useMemo(() => {
    const latestEnd = new Map();
    for (const m of memberships || []) {
      const end = parseFlexibleDate(m.expiryDate);
      if (!m.chainKey || !end) continue;
      if (!latestEnd.has(m.chainKey) || end > latestEnd.get(m.chainKey)) latestEnd.set(m.chainKey, end);
    }
    const ids = new Set();
    for (const m of memberships || []) {
      const end = parseFlexibleDate(m.expiryDate);
      if (m.chainKey && end && end < latestEnd.get(m.chainKey)) ids.add(m.id);
    }
    return ids;
  }, [memberships]);

  // Renewal = a new paid sale, so it needs the amount actually received.
  const todayIso = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const [renewTarget, setRenewTarget] = useState(null);
  const [renewForm, setRenewForm] = useState({ amount: '', paymentMode: 'Cash', saleDate: '' });
  const [renewSaving, setRenewSaving] = useState(false);
  const openRenew = (member) => {
    setRenewTarget(member);
    setRenewForm({
      amount: String(Number(member?.amount) || Number(member?.price) || ''),
      // Anything not offered here (e.g. 'Credit Card', 'Membership') starts as Cash,
      // so the mode saved is always the one the dropdown shows.
      paymentMode: RENEW_PAYMENT_MODES.includes(member?.paymentMode) ? member.paymentMode : 'Cash',
      saleDate: todayIso()
    });
  };
  // Set while the customer is at the terminal; holds the renewal waiting on it.
  const [renewCardPayment, setRenewCardPayment] = useState(null);

  const submitRenew = async (e) => {
    e.preventDefault();
    if (!renewTarget || renewSaving) return;
    if (renewForm.paymentMode === PINE_LABS) {
      // The renewal is only recorded once the terminal approves.
      setRenewCardPayment({ target: renewTarget, amount: Number(renewForm.amount) });
      return;
    }
    await finishRenew(renewForm.paymentMode, null);
  };

  const finishRenew = async (paymentMode, payment, target = renewTarget) => {
    setRenewSaving(true);
    try {
      const sale = await renewMembership(target, {
        amount: Number(renewForm.amount),
        paymentMode,
        pineLabsTxnRef: payment?.txnRef || '',
        saleDate: renewForm.saleDate
      });
      if (sale) setRenewTarget(null);
    } finally {
      setRenewSaving(false);
    }
  };
  const [editMember, setEditMember] = useState(null);
  const [editForm, setEditForm] = useState({
    customerName: '',
    phone: '',
    email: '',
    vehicleNo: '',
    vehicleModel: '',
    planName: '',
    amount: '',
    status: 'Active',
    washesUsed: 0,
    maxWashes: 30,
    isUnlimited: false,
    startDate: '',
    expiryDate: '',
    paymentMode: 'Cash',
    serviceKey: 'car-wash'
  });
  const [modalLoading, setModalLoading] = useState(false);
  const [modalError, setModalError] = useState('');

  const formatDateForInput = (dateStr) => {
    if (!dateStr) return '';
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return '';
    return d.toISOString().split('T')[0];
  };

  const openEditModal = (member) => {
    if (!member) return;
    setEditMember(member);
    setModalError('');

    const isUnlimited = member.maxWashes === 999 || member.maxWashes === 'Unlimited' || member.unlimited;
    const sDate = formatDateForInput(member.startDate) || new Date().toISOString().split('T')[0];
    const eDate = formatDateForInput(member.expiryDate) || new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString().split('T')[0];

    setEditForm({
      customerName: member.customerName || '',
      phone: member.phone || '',
      email: member.email || member.customerEmail || '',
      vehicleNo: member.vehicleNo || (Array.isArray(member.boundVehicles) ? member.boundVehicles[0] : '') || '',
      vehicleModel: member.vehicleModel || '',
      planName: member.planName || 'Monthly Unlimited Wash',
      amount: Number(member.amount) || Number(member.price) || 0,
      status: member.status || 'Active',
      washesUsed: Number(member.washesUsed) || 0,
      maxWashes: isUnlimited ? 'Unlimited' : (member.maxWashes || 30),
      isUnlimited: Boolean(isUnlimited),
      startDate: sDate,
      expiryDate: eDate,
      paymentMode: member.paymentMode || 'Cash',
      serviceKey: member.serviceKey || 'car-wash'
    });
  };

  const handleSaveEdit = async (e) => {
    e.preventDefault();
    if (!editMember) return;
    setModalLoading(true);
    setModalError('');

    try {
      if (!editForm.customerName.trim()) {
        setModalError('Customer name is required');
        setModalLoading(false);
        return;
      }

      const payload = {
        customerName: editForm.customerName.trim(),
        phone: editForm.phone.trim(),
        email: editForm.email.trim(),
        customerEmail: editForm.email.trim(),
        vehicleNo: editForm.vehicleNo.trim().toUpperCase(),
        boundVehicles: [editForm.vehicleNo.trim().toUpperCase()],
        vehicleModel: editForm.vehicleModel.trim(),
        planName: editForm.planName.trim(),
        amount: Number(editForm.amount) || 0,
        price: Number(editForm.amount) || 0,
        amountPaid: Number(editForm.amount) || 0,
        status: editForm.status,
        washesUsed: Number(editForm.washesUsed) || 0,
        maxWashes: editForm.isUnlimited ? 999 : (Number(editForm.maxWashes) || 30),
        unlimited: Boolean(editForm.isUnlimited),
        startDate: editForm.startDate,
        expiryDate: editForm.expiryDate,
        paymentMode: editForm.paymentMode,
        serviceKey: editForm.serviceKey
      };

      if (updateMembership) {
        await updateMembership(editMember.id || editMember._id || editMember.passId, payload);
      }

      setEditMember(null);
      if (selectedMember && (selectedMember.id === editMember.id || selectedMember._id === editMember._id)) {
        setSelectedMember(prev => prev ? { ...prev, ...payload } : null);
      }
    } catch (err) {
      setModalError(err.message || 'Failed to update membership');
    } finally {
      setModalLoading(false);
    }
  };

  const handleLogWash = async (member) => {
    if (!member || !logMembershipWash) return;
    await logMembershipWash({
      vehicleNo: member.vehicleNo,
      customerName: member.customerName,
      customerEmail: member.email,
      phone: member.phone,
      vehicleModel: member.vehicleModel,
      membershipName: member.planName,
      serviceKey: member.serviceKey || 'car-wash'
    });
  };

  const handleDeleteMembership = async (member) => {
    if (!member) return;
    const id = member.id || member.passId || '';
    const name = member.customerName || 'customer';
    const plate = member.vehicleNo ? ` [${member.vehicleNo}]` : '';
    if (!window.confirm(`Are you sure you want to delete membership ${id} (${name}${plate})?`)) {
      return;
    }
    if (deleteMembership) {
      await deleteMembership(member);
    }
    if (selectedMember && selectedMember.id === member.id) {
      setSelectedMember(null);
    }
  };

  const columns = [
    {
      header: 'Membership ID',
      accessorKey: 'id',
      cell: (row) => <span className="font-bold text-gray-900">{row.id || row.passId}</span>
    },
    {
      header: 'Customer Details',
      accessorKey: 'customerName',
      cell: (row) => (
        <div>
          <p className="font-bold text-gray-900">{row.customerName}</p>
          <p className="text-[11px] text-gray-500">{row.phone}</p>
        </div>
      )
    },
    {
      header: 'Vehicle Registered',
      accessorKey: 'vehicleNo',
      cell: (row) => (
        <div className="flex items-center gap-1.5">
          {vehicleImageFor(row) ? (
            <a href={vehicleImageFor(row)} target="_blank" rel="noreferrer" onClick={e => e.stopPropagation()}>
              <img src={vehicleImageFor(row)} alt="Vehicle" className="w-9 h-9 rounded-lg object-cover border border-gray-200" />
            </a>
          ) : (
            <Car className="w-3.5 h-3.5 text-amber-500" />
          )}
          <div>
            <span className="font-extrabold text-gray-800 block">{row.vehicleNo || (Array.isArray(row.boundVehicles) ? row.boundVehicles[0] : '—')}</span>
            <span className="text-[10px] text-gray-400">{row.vehicleModel}</span>
          </div>
        </div>
      )
    },
    {
      header: 'Plan Tier',
      accessorKey: 'planName',
      cell: (row) => (
        <div className="flex flex-col items-start gap-0.5">
          <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-blue-50 text-blue-800 border border-blue-100">
            {row.planName}
          </span>
          <span className="text-[11px] font-black text-emerald-700">
            ₹{(Number(row.amount) || Number(row.price) || 0).toLocaleString('en-IN')}
          </span>
        </div>
      )
    },
    {
      header: 'Washes Used',
      accessorKey: 'washesUsed',
      cell: (row) => {
        const isUnlimited = row.maxWashes === 999 || row.maxWashes === 'Unlimited' || row.unlimited;
        const displayLimit = isUnlimited ? '∞' : (row.maxWashes || 30);
        const percent = isUnlimited ? 100 : Math.min(100, ((row.washesUsed || 0) / (row.maxWashes || 1)) * 100);
        return (
          <div className="flex items-center gap-2">
            <div className="w-16 h-2 bg-gray-100 rounded-full overflow-hidden">
              <div
                className="h-full bg-amber-500 rounded-full transition-all"
                style={{ width: `${percent}%` }}
              />
            </div>
            <span className="font-bold text-gray-700">{row.washesUsed || 0}/{displayLimit}</span>
          </div>
        );
      }
    },
    {
      header: 'Validity Period',
      accessorKey: 'expiryDate',
      cell: (row) => (
        <div className="leading-tight">
          <span className="font-semibold text-gray-700 block">
            {row.startDateLabel || row.startDate} → {row.expiryDateLabel || row.expiryDate}
          </span>
          {row.isStacked && (
            <span className="text-[10px] font-bold text-blue-600">
              Stacked after previous pass
            </span>
          )}
        </div>
      )
    },
    {
      header: 'Status',
      accessorKey: 'status',
      cell: (row) => (
        <div>
          <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-black ${
            row.status === 'Active' ? 'bg-emerald-100 text-emerald-700' :
            row.status === 'Expiring Soon' ? 'bg-amber-100 text-amber-700' :
            row.status === 'Queued' ? 'bg-blue-100 text-blue-700' : 'bg-rose-100 text-rose-700'
          }`}>
            {row.status === 'Queued' ? 'Queued / Upgraded' : row.status}
          </span>
          {renewedIds.has(row.id) && (
            <span className="block mt-1 text-[10px] font-bold text-emerald-700">Renewed</span>
          )}
        </div>
      )
    },
    {
      header: 'Actions',
      cell: (row) => (
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => handleLogWash(row)}
            className="px-2 py-1 text-[10px] font-extrabold text-white rounded-lg shadow-2xs bg-emerald-600 hover:bg-emerald-700 flex items-center gap-1 active:scale-95 transition-all"
            title="Log completed wash for this member"
          >
            <Sparkles className="w-3 h-3 text-emerald-200" /> Wash Done
          </button>
          <button
            onClick={() => openEditModal(row)}
            className="px-2 py-1 text-[10px] font-extrabold text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 rounded-lg shadow-2xs flex items-center gap-1 active:scale-95 transition-all"
            title="Edit membership details"
          >
            <Pencil className="w-3 h-3 text-amber-600" /> Edit
          </button>
          <button
            onClick={() => setSelectedMember(row)}
            className="px-2.5 py-1 text-[11px] font-bold text-white rounded-lg shadow-2xs hover:opacity-90 active:scale-95 transition-all"
            style={{ backgroundColor: '#e07b2a' }}
          >
            Manage
          </button>
          <button
            onClick={() => handleDeleteMembership(row)}
            className="p-1.5 text-gray-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors active:scale-95"
            title="Delete this membership"
          >
            <Trash2 className="w-4 h-4" />
          </button>
          {(row.status === 'Expired' || row.status === 'Expiring Soon') && !renewedIds.has(row.id) && (
            <button
              onClick={() => openRenew(row)}
              className="p-1 text-emerald-600 hover:bg-emerald-50 rounded-lg"
              title="Quick Renew"
            >
              <RefreshCw className="w-4 h-4" />
            </button>
          )}
        </div>
      )
    }
  ];

  return (
    <div className="space-y-6">
      {/* Header Bar */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 bg-white border border-gray-200 rounded-2xl p-5 shadow-sm">
        <div>
          <h1 className="text-xl font-extrabold text-gray-900">Membership Subscriptions</h1>
          <p className="text-xs text-gray-500 mt-0.5">
            Monitor active monthly wash passes, annual VIP memberships, expiration renewals, and update pass details.
          </p>
        </div>
      </div>

      {/* KPI Cards */}
      {(() => {
        const activeCount = memberships.filter(m => m.status === 'Active').length;
        const expiringCount = memberships.filter(m => m.status === 'Expiring Soon').length;
        const queuedCount = memberships.filter(m => m.status === 'Queued').length;
        const totalAmount = memberships.reduce((sum, m) => sum + (Number(m.amount) || Number(m.price) || 0), 0);

        return (
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            <div className="bg-white border border-gray-200 rounded-xl p-4 flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-emerald-100 text-emerald-600 flex items-center justify-center font-bold">
                <CheckCircle2 className="w-5 h-5" />
              </div>
              <div>
                <p className="text-[10px] font-bold text-gray-400 uppercase">Active Subscriptions</p>
                <p className="text-lg font-black text-gray-900">{activeCount} Passholders</p>
              </div>
            </div>

            <div className="bg-white border border-gray-200 rounded-xl p-4 flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-amber-100 text-amber-600 flex items-center justify-center font-bold">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div>
                <p className="text-[10px] font-bold text-gray-400 uppercase">Expiring This Month</p>
                <p className="text-lg font-black text-amber-600">{expiringCount} Memberships</p>
              </div>
            </div>

            <div className="bg-white border border-gray-200 rounded-xl p-4 flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-blue-100 text-blue-700 flex items-center justify-center font-bold">
                <Clock className="w-5 h-5" />
              </div>
              <div>
                <p className="text-[10px] font-bold text-gray-400 uppercase">Queued Upgrades</p>
                <p className="text-lg font-black text-blue-700">{queuedCount} Scheduled</p>
              </div>
            </div>

            <div className="bg-white border border-gray-200 rounded-xl p-4 flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-blue-100 text-blue-800 flex items-center justify-center font-bold">
                <CreditCard className="w-5 h-5" />
              </div>
              <div>
                <p className="text-[10px] font-bold text-gray-400 uppercase">MRR (Monthly Recurring)</p>
                <p className="text-lg font-black text-blue-900">₹{totalAmount > 0 ? `${totalAmount.toLocaleString('en-IN')}` : '0'}</p>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Main Table */}
      {(() => {
        const sortedMemberships = [...(enrichedMemberships || [])].sort((a, b) => {
          const getSortTime = (item) => {
            if (!item) return 0;
            const raw = item.startDate || item.startDateLabel || item.purchasedAt || item.date || item.createdAt;
            const d = parseFlexibleDate(raw);
            return (d && !isNaN(d.getTime())) ? d.getTime() : 0;
          };
          return getSortTime(b) - getSortTime(a);
        });

        return (
          <DataTable
            columns={columns}
            data={sortedMemberships}
            searchPlaceholder="Search by customer, car name, plate, plan or ID..."
            searchKeys={['customerName', 'vehicleNo', 'vehicleModel', 'vehicleBrand', 'vehicleSearch', 'boundVehicles', 'id', 'passId', 'planName', 'phone']}
            filterKey="status"
            filterOptions={['All', 'Active', 'Queued', 'Expiring Soon', 'Expired']}
          />
        );
      })()}

      {/* ── MODAL: EDIT MEMBERSHIP ────────────────────────────────── */}
      <AdminModal
        isOpen={!!editMember}
        onClose={() => setEditMember(null)}
        title={`Edit Membership: ${editMember?.id || editMember?.passId || ''}`}
        subtitle={`Update subscription details and database records for ${editMember?.customerName || 'Customer'}`}
        maxWidth="max-w-2xl"
      >
        <form onSubmit={handleSaveEdit} className="space-y-4 text-xs">
          {modalError && (
            <div className="flex items-center gap-2 p-2.5 bg-red-50 border border-red-200 rounded-xl text-xs font-bold text-red-600">
              <AlertCircle className="w-4 h-4 flex-shrink-0" />
              <span>{modalError}</span>
            </div>
          )}

          {/* Section: Customer Info */}
          <div>
            <span className="font-extrabold text-gray-800 text-xs block mb-2">1. Customer Information</span>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="font-bold text-gray-700 block mb-1">Customer Name *</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Rahul Sharma"
                  value={editForm.customerName}
                  onChange={(e) => setEditForm({ ...editForm, customerName: e.target.value })}
                  className="w-full px-3.5 py-2 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:border-amber-500 font-semibold"
                />
              </div>
              <div>
                <label className="font-bold text-gray-700 block mb-1">Phone Number</label>
                <input
                  type="tel"
                  placeholder="e.g. 9876543210"
                  value={editForm.phone}
                  onChange={(e) => setEditForm({ ...editForm, phone: e.target.value })}
                  className="w-full px-3.5 py-2 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:border-amber-500 font-semibold"
                />
              </div>
              <div>
                <label className="font-bold text-gray-700 block mb-1">Customer Email</label>
                <input
                  type="email"
                  placeholder="e.g. rahul@example.com"
                  value={editForm.email}
                  onChange={(e) => setEditForm({ ...editForm, email: e.target.value })}
                  className="w-full px-3.5 py-2 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:border-amber-500 font-semibold"
                />
              </div>
            </div>
          </div>

          {/* Section: Vehicle Info */}
          <div className="pt-2 border-t border-gray-100">
            <span className="font-extrabold text-gray-800 text-xs block mb-2">2. Registered Vehicle</span>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="font-bold text-gray-700 block mb-1">Vehicle Plate Number *</label>
                <input
                  type="text"
                  placeholder="e.g. MH01AB1234"
                  value={editForm.vehicleNo}
                  onChange={(e) => setEditForm({ ...editForm, vehicleNo: e.target.value.toUpperCase() })}
                  className="w-full px-3.5 py-2 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:border-amber-500 font-extrabold uppercase tracking-wider"
                />
              </div>
              <div>
                <label className="font-bold text-gray-700 block mb-1">Vehicle Model / Brand</label>
                <input
                  type="text"
                  placeholder="e.g. Honda City / BMW 3 Series"
                  value={editForm.vehicleModel}
                  onChange={(e) => setEditForm({ ...editForm, vehicleModel: e.target.value })}
                  className="w-full px-3.5 py-2 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:border-amber-500 font-semibold"
                />
              </div>
            </div>
          </div>

          {/* Section: Plan & Pricing */}
          <div className="pt-2 border-t border-gray-100">
            <span className="font-extrabold text-gray-800 text-xs block mb-2">3. Plan & Pricing</span>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="font-bold text-gray-700 block mb-1">Plan Tier / Name *</label>
                <input
                  type="text"
                  required
                  list="membership-plans"
                  placeholder="e.g. Monthly Unlimited Wash"
                  value={editForm.planName}
                  onChange={(e) => setEditForm({ ...editForm, planName: e.target.value })}
                  className="w-full px-3.5 py-2 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:border-amber-500 font-semibold"
                />
                <datalist id="membership-plans">
                  {POPULAR_PLANS.map(p => <option key={p} value={p} />)}
                </datalist>
              </div>
              <div>
                <label className="font-bold text-gray-700 block mb-1">Price / Amount (₹)</label>
                <input
                  type="number"
                  min="0"
                  placeholder="e.g. 2499"
                  value={editForm.amount}
                  onChange={(e) => setEditForm({ ...editForm, amount: e.target.value })}
                  className="w-full px-3.5 py-2 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:border-amber-500 font-black text-emerald-700"
                />
              </div>
              <div>
                <label className="font-bold text-gray-700 block mb-1">Payment Mode</label>
                <select
                  value={editForm.paymentMode}
                  onChange={(e) => setEditForm({ ...editForm, paymentMode: e.target.value })}
                  className="w-full px-3.5 py-2 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:border-amber-500 font-semibold"
                >
                  {PAYMENT_MODES.map(pm => <option key={pm} value={pm}>{pm}</option>)}
                </select>
              </div>
            </div>
          </div>

          {/* Section: Usage & Limits */}
          <div className="pt-2 border-t border-gray-100">
            <span className="font-extrabold text-gray-800 text-xs block mb-2">4. Wash Limits & Usage</span>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
              <div>
                <label className="font-bold text-gray-700 block mb-1">Washes Completed / Used</label>
                <input
                  type="number"
                  min="0"
                  value={editForm.washesUsed}
                  onChange={(e) => setEditForm({ ...editForm, washesUsed: Math.max(0, parseInt(e.target.value) || 0) })}
                  className="w-full px-3.5 py-2 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:border-amber-500 font-bold"
                />
              </div>
              <div>
                <label className="font-bold text-gray-700 block mb-1">Max Total Washes</label>
                <input
                  type="number"
                  min="1"
                  disabled={editForm.isUnlimited}
                  placeholder={editForm.isUnlimited ? 'Unlimited (∞)' : '30'}
                  value={editForm.isUnlimited ? '' : editForm.maxWashes}
                  onChange={(e) => setEditForm({ ...editForm, maxWashes: Math.max(1, parseInt(e.target.value) || 1) })}
                  className="w-full px-3.5 py-2 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:border-amber-500 font-bold disabled:opacity-50 disabled:bg-gray-100"
                />
              </div>
              <div className="flex items-center pb-2.5">
                <label className="flex items-center gap-2 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={editForm.isUnlimited}
                    onChange={(e) => setEditForm({ ...editForm, isUnlimited: e.target.checked })}
                    className="w-4 h-4 rounded accent-amber-500 cursor-pointer"
                  />
                  <span className="font-bold text-gray-800 text-xs">Unlimited Washes</span>
                </label>
              </div>
            </div>
          </div>

          {/* Section: Dates & Status */}
          <div className="pt-2 border-t border-gray-100">
            <span className="font-extrabold text-gray-800 text-xs block mb-2">5. Validity & Status</span>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="font-bold text-gray-700 block mb-1">Start Date</label>
                <input
                  type="date"
                  value={editForm.startDate}
                  onChange={(e) => setEditForm({ ...editForm, startDate: e.target.value })}
                  className="w-full px-3.5 py-2 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:border-amber-500 font-semibold"
                />
              </div>
              <div>
                <label className="font-bold text-gray-700 block mb-1">Expiration Date</label>
                <input
                  type="date"
                  value={editForm.expiryDate}
                  onChange={(e) => setEditForm({ ...editForm, expiryDate: e.target.value })}
                  className="w-full px-3.5 py-2 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:border-amber-500 font-semibold"
                />
              </div>
              <div>
                <label className="font-bold text-gray-700 block mb-1">Subscription Status</label>
                <select
                  value={editForm.status}
                  onChange={(e) => setEditForm({ ...editForm, status: e.target.value })}
                  className="w-full px-3.5 py-2 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:border-amber-500 font-bold"
                >
                  {STATUS_OPTIONS.map(st => <option key={st} value={st}>{st}</option>)}
                </select>
              </div>
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex justify-end gap-2 pt-3 border-t border-gray-100">
            <button
              type="button"
              onClick={() => setEditMember(null)}
              className="px-4 py-2 font-bold text-gray-600 bg-gray-100 hover:bg-gray-200 rounded-xl transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={modalLoading}
              className="px-5 py-2 font-extrabold text-white rounded-xl shadow-xs disabled:opacity-60 flex items-center gap-1.5 transition-all active:scale-95"
              style={{ backgroundColor: '#e07b2a' }}
            >
              {modalLoading ? (
                <>
                  <div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                  <span>Saving to Database...</span>
                </>
              ) : (
                <>
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Save Changes</span>
                </>
              )}
            </button>
          </div>
        </form>
      </AdminModal>

      {/* ── MODAL: MANAGE / DETAILS ────────────────────────────────── */}
      <AdminModal
        isOpen={!!selectedMember}
        onClose={() => setSelectedMember(null)}
        title={`Membership Details: ${selectedMember?.id || selectedMember?.passId || ''}`}
        subtitle={selectedMember?.customerName}
      >
        {selectedMember && (
          <div className="space-y-4 text-xs">
            {vehicleImageFor(selectedMember) && (
              <a href={vehicleImageFor(selectedMember)} target="_blank" rel="noreferrer" className="block">
                <img src={vehicleImageFor(selectedMember)} alt="Vehicle" className="w-full max-h-48 object-cover rounded-xl border border-gray-200" />
              </a>
            )}
            <div className="p-3 bg-gray-50 rounded-xl border border-gray-100 grid grid-cols-2 gap-3">
              <div>
                <span className="text-gray-400 font-bold block">Customer Phone</span>
                <span className="font-extrabold text-gray-900">{selectedMember.phone || '—'}</span>
              </div>
              <div>
                <span className="text-gray-400 font-bold block">Registered Vehicle</span>
                <span className="font-extrabold text-gray-900">{selectedMember.vehicleNo || (Array.isArray(selectedMember.boundVehicles) ? selectedMember.boundVehicles[0] : '—')} ({selectedMember.vehicleModel || 'Car'})</span>
              </div>
              <div>
                <span className="text-gray-400 font-bold block">Plan Tier & Price</span>
                <div className="flex items-center gap-1.5 mt-0.5">
                  <span className="font-extrabold text-amber-700">{selectedMember.planName}</span>
                  <span className="font-black text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded-md text-[10px]">
                    ₹{(Number(selectedMember.amount) || Number(selectedMember.price) || 0).toLocaleString('en-IN')}
                  </span>
                </div>
              </div>
              <div>
                <span className="text-gray-400 font-bold block">Washes Used</span>
                <span className="font-extrabold text-gray-900">
                  {selectedMember.maxWashes === 999 || selectedMember.maxWashes === 'Unlimited' || selectedMember.unlimited
                    ? `${selectedMember.washesUsed || 0} Washes (Unlimited)`
                    : `${selectedMember.washesUsed || 0} of ${selectedMember.maxWashes || 30} Washes`}
                </span>
              </div>
            </div>

            {selectedMember.status === 'Queued' && (
              <div className="p-3 bg-blue-50 border border-blue-200 rounded-xl text-blue-900 font-bold leading-relaxed">
                ⏭️ Upgraded pass queued — it starts on {selectedMember.startDateLabel || selectedMember.startDate},
                the day the customer's current plan expires, and runs until {selectedMember.expiryDateLabel || selectedMember.expiryDate}.
              </div>
            )}

            <div className="grid grid-cols-3 gap-3">
              <div>
                <span className="text-gray-400 font-bold block">Start Date</span>
                <span className="font-semibold text-gray-800">{selectedMember.startDateLabel || selectedMember.startDate}</span>
              </div>
              <div>
                <span className="text-gray-400 font-bold block">Expiration Date</span>
                <span className="font-semibold text-gray-800">{selectedMember.expiryDateLabel || selectedMember.expiryDate}</span>
              </div>
              <div>
                <span className="text-gray-400 font-bold block">Status</span>
                <span className={`font-extrabold ${
                  selectedMember.status === 'Queued' ? 'text-blue-700' :
                  selectedMember.status === 'Expired' ? 'text-rose-600' : 'text-emerald-700'
                }`}>
                  {selectedMember.statusLabel || selectedMember.status}
                </span>
              </div>
            </div>

            <div className="pt-3 border-t border-gray-100 space-y-2">
              <span className="font-bold text-gray-700 block">Actions & Status Control</span>
              <button
                type="button"
                onClick={async () => {
                  await handleLogWash(selectedMember);
                  setSelectedMember(prev => prev ? { ...prev, washesUsed: (prev.washesUsed || 0) + 1 } : null);
                }}
                className="w-full py-2.5 px-3 text-xs font-black text-white rounded-xl shadow-xs bg-emerald-600 hover:bg-emerald-700 flex items-center justify-center gap-1.5 transition-all active:scale-95"
              >
                <CheckCircle2 className="w-4 h-4 text-emerald-200" /> Log Completed Wash (Mark Wash Done)
              </button>
              <div className="grid grid-cols-4 gap-2">
                <button
                  onClick={() => {
                    const m = selectedMember;
                    setSelectedMember(null);
                    openEditModal(m);
                  }}
                  className="py-2 px-2 text-xs font-bold text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 rounded-xl shadow-xs flex items-center justify-center gap-1 text-center active:scale-95 transition-all"
                >
                  <Pencil className="w-3.5 h-3.5 text-amber-600" />
                  <span>Edit</span>
                </button>
                <button
                  onClick={() => {
                    openRenew(selectedMember);
                    setSelectedMember(null);
                  }}
                  className="py-2 px-2 text-xs font-bold text-white rounded-xl shadow-xs text-center active:scale-95 transition-all"
                  style={{ backgroundColor: '#e07b2a' }}
                >
                  Renew
                </button>
                <button
                  onClick={() => {
                    updateMembershipStatus(selectedMember.id || selectedMember.passId, 'Expired');
                    setSelectedMember(null);
                  }}
                  className="py-2 px-2 text-xs font-bold text-rose-600 bg-rose-50 border border-rose-200 rounded-xl hover:bg-rose-100 text-center active:scale-95 transition-all"
                >
                  Suspend
                </button>
                <button
                  onClick={() => {
                    handleDeleteMembership(selectedMember);
                  }}
                  className="py-2 px-2 text-xs font-bold text-white bg-rose-600 hover:bg-rose-700 rounded-xl shadow-xs flex items-center justify-center gap-1 text-center active:scale-95 transition-all"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Delete</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </AdminModal>

      {/* Renew: records a new membership sale for the amount received */}
      <AdminModal
        isOpen={!!renewTarget}
        onClose={() => !renewSaving && setRenewTarget(null)}
        title="Renew Membership"
        subtitle={renewTarget ? `${renewTarget.customerName || ''} · ${renewTarget.vehicleNo || ''} · ${renewTarget.planName || renewTarget.packageName || ''}` : ''}
      >
        {renewTarget && (
          <form onSubmit={submitRenew} className="space-y-3 text-xs">
            <p className="text-gray-500">
              The renewal is saved as a new sale on the date below. The original purchase stays on its own date, so past revenue is not moved.
            </p>
            <label className="block">
              <span className="font-bold text-gray-700 block mb-1">Amount received (₹)</span>
              <input
                type="number"
                min="1"
                step="1"
                required
                value={renewForm.amount}
                onChange={(e) => setRenewForm({ ...renewForm, amount: e.target.value })}
                className="w-full px-3 py-2 border border-gray-200 rounded-xl font-bold text-gray-900 focus:outline-none focus:border-amber-500"
              />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="font-bold text-gray-700 block mb-1">Payment mode</span>
                <select
                  value={renewForm.paymentMode}
                  onChange={(e) => setRenewForm({ ...renewForm, paymentMode: e.target.value })}
                  className="w-full px-3 py-2 border border-gray-200 rounded-xl font-bold text-gray-900 bg-white"
                >
                  {RENEW_PAYMENT_MODES.map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              </label>
              <label className="block">
                <span className="font-bold text-gray-700 block mb-1">Payment date</span>
                <input
                  type="date"
                  required
                  max={todayIso()}
                  value={renewForm.saleDate}
                  onChange={(e) => setRenewForm({ ...renewForm, saleDate: e.target.value })}
                  className="w-full px-3 py-2 border border-gray-200 rounded-xl font-bold text-gray-900"
                />
              </label>
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" disabled={renewSaving} onClick={() => setRenewTarget(null)} className="px-4 py-2 rounded-xl border border-gray-200 font-bold text-gray-600">
                Cancel
              </button>
              <button type="submit" disabled={renewSaving} className="px-4 py-2 rounded-xl font-bold text-white disabled:opacity-60" style={{ backgroundColor: '#e07b2a' }}>
                {renewSaving ? 'Saving…' : 'Record renewal'}
              </button>
            </div>
          </form>
        )}
      </AdminModal>

      {/* The member is at the card machine; the renewal is recorded on approval. */}
      <PineLabsPaymentModal
        isOpen={Boolean(renewCardPayment)}
        amount={renewCardPayment?.amount || 0}
        source="offline-sale"
        departmentKey={renewCardPayment?.target?.serviceKey || 'car-wash'}
        customerName={renewCardPayment?.target?.customerName}
        phone={renewCardPayment?.target?.phone}
        vehicleNo={renewCardPayment?.target?.vehicleNo}
        onPaid={async (payment) => {
          const pending = renewCardPayment;
          setRenewCardPayment(null);
          if (pending) await finishRenew(PINE_LABS, payment, pending.target);
        }}
        onCancel={() => setRenewCardPayment(null)}
        onPayCash={async () => {
          const pending = renewCardPayment;
          setRenewCardPayment(null);
          setRenewForm((f) => ({ ...f, paymentMode: 'Cash' }));
          if (pending) await finishRenew('Cash', null, pending.target);
        }}
      />
    </div>
  );
}
