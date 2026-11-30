import { useCallback, useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';
import { BusFront, Pencil, Phone, Plus, UserRound } from 'lucide-react-native';
import { api } from '../api';
import { radius, space, useTheme } from '../theme';
import { Button, Card, ErrorText, Field, Segmented, T } from './ui';

const EMPTY_BUS = { busNumber: '', plate: '', capacity: '', deviceId: '' };
const EMPTY_DRIVER = { name: '', username: '', password: '', phone: '' };

/** A small coloured label, e.g. "Active" or "In maintenance" */
function Tag({ text, tone }) {
  const { t } = useTheme();
  const c = { green: [t.greenTint, t.green], gold: [t.goldTint, t.goldText], red: [t.redTint, t.red], muted: [t.surface2, t.muted] }[tone];
  return (
    <View style={{ alignSelf: 'flex-start', backgroundColor: c[0], borderRadius: radius.pill, paddingHorizontal: 10, paddingVertical: 3, marginTop: 6 }}>
      <T v="caption" color={c[1]}>{text}</T>
    </View>
  );
}

function IconBox({ icon: Icon }) {
  const { t } = useTheme();
  return (
    <View style={{ width: 40, height: 40, borderRadius: radius.input, backgroundColor: t.goldTint, alignItems: 'center', justifyContent: 'center' }}>
      <Icon size={20} color={t.goldText} />
    </View>
  );
}

function EditButton({ label, onPress }) {
  const { t } = useTheme();
  return (
    <Pressable onPress={onPress} hitSlop={12} accessibilityRole="button" accessibilityLabel={label}
      style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}>
      <Pencil size={18} color={t.muted} />
    </Pressable>
  );
}

/** Why riders can or cannot see a driver's number: the driver must agree and the office must approve */
function phoneState(d) {
  if (!d.phone) return { text: 'No phone number', tone: 'muted' };
  if (d.sharesPhone && d.phoneConsent) return { text: 'Riders can see the number', tone: 'green' };
  if (d.phoneConsent) return { text: 'Driver agrees · waiting for your approval', tone: 'gold' };
  if (d.sharesPhone) return { text: 'Approved · driver has not agreed', tone: 'muted' };
  return { text: 'Hidden from riders', tone: 'muted' };
}

/**
 * The transportation office's buses and drivers: add them, edit them, put a bus in maintenance,
 * and approve whether riders may see a driver's phone number (US17).
 */
export default function AdminFleet({ token }) {
  const { t } = useTheme();
  const [view, setView] = useState('buses');
  const [buses, setBuses] = useState(null);
  const [drivers, setDrivers] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // The open form: { kind: 'bus' | 'driver', id: null (new) or the id being edited }
  const [form, setForm] = useState(null);
  const [values, setValues] = useState({});

  const load = useCallback(async () => {
    try {
      const [b, d] = await Promise.all([api('/admin/buses', { token }), api('/admin/drivers', { token })]);
      setBuses(b.buses);
      setDrivers(d.drivers);
      setError('');
    } catch (e) {
      setError(e.message);
    }
  }, [token]);

  useEffect(() => { load(); }, [load]);

  const set = (k) => (v) => setValues((f) => ({ ...f, [k]: v }));

  function open(kind, item) {
    setError('');
    setForm({ kind, id: item?.id ?? null });
    if (kind === 'bus') setValues(item ? { plate: item.plate, capacity: String(item.capacity) } : EMPTY_BUS);
    else setValues(item ? { name: item.name, phone: item.phone ?? '' } : EMPTY_DRIVER);
  }

  async function run(action) {
    setBusy(true);
    setError('');
    try {
      await action();
      setForm(null);
      await load();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  function save() {
    const v = values;
    if (form.kind === 'bus') {
      const capacity = Number(v.capacity);
      if (!Number.isInteger(capacity) || capacity <= 0) { setError('Enter the number of seats as a whole number.'); return; }
      return run(() => (form.id
        ? api(`/admin/buses/${form.id}`, { token, method: 'PATCH', body: { plate: v.plate.trim(), capacity } })
        : api('/admin/buses', { token, method: 'POST', body: { busNumber: v.busNumber.trim(), plate: v.plate.trim(), capacity, deviceId: v.deviceId.trim() } })));
    }
    if (!v.name.trim()) { setError('Enter the driver\'s name.'); return; }
    return run(() => (form.id
      ? api(`/admin/drivers/${form.id}`, { token, method: 'PATCH', body: { name: v.name.trim(), phone: v.phone.trim() || null } })
      : api('/admin/drivers', { token, method: 'POST', body: { name: v.name.trim(), username: v.username.trim(), password: v.password, phone: v.phone.trim() || null } })));
  }

  const toggleBus = (b) => run(() => api(`/admin/buses/${b.id}`, { token, method: 'PATCH', body: { status: b.status === 'active' ? 'maintenance' : 'active' } }));
  const toggleApproval = (d) => run(() => api(`/admin/drivers/${d.id}`, { token, method: 'PATCH', body: { sharesPhone: !d.sharesPhone } }));

  const formCard = form && (
    <Card style={{ marginBottom: space.m }}>
      <T v="title2">{form.kind === 'bus' ? (form.id ? 'Edit bus' : 'Add a bus') : (form.id ? 'Edit driver' : 'Add a driver')}</T>
      {form.kind === 'bus' && !form.id && (
        <View style={{ flexDirection: 'row', gap: space.s }}>
          <Field style={{ flex: 1 }} label="Bus number" value={values.busNumber} onChangeText={set('busNumber')} placeholder="07" maxLength={10} />
          <Field style={{ flex: 1 }} label="Seats" value={values.capacity} onChangeText={set('capacity')} placeholder="50" keyboardType="number-pad" maxLength={3} />
        </View>
      )}
      {form.kind === 'bus' && form.id && (
        <Field label="Seats" value={values.capacity} onChangeText={set('capacity')} placeholder="50" keyboardType="number-pad" maxLength={3} />
      )}
      {form.kind === 'bus' && <Field label="Plate" value={values.plate} onChangeText={set('plate')} placeholder="ABC-1234" autoCapitalize="characters" maxLength={20} />}
      {form.kind === 'bus' && !form.id && (
        <Field label="Phone on the bus (device name)" value={values.deviceId} onChangeText={set('deviceId')} placeholder="phone_bus_07" autoCapitalize="none" maxLength={40} />
      )}
      {form.kind === 'driver' && <Field label="Name" value={values.name} onChangeText={set('name')} placeholder="Full name" maxLength={80} />}
      {form.kind === 'driver' && !form.id && (
        <>
          <Field label="Username" value={values.username} onChangeText={set('username')} placeholder="driver5" autoCapitalize="none" autoCorrect={false} maxLength={40} />
          <Field label="First password (at least 8 characters)" value={values.password} onChangeText={set('password')} secureTextEntry autoCapitalize="none" maxLength={72} />
        </>
      )}
      {form.kind === 'driver' && (
        <Field label="Phone (optional)" value={values.phone} onChangeText={set('phone')} placeholder="+20 1xx xxx xxxx" keyboardType="phone-pad" maxLength={20} />
      )}
      {form.kind === 'driver' && !form.id && (
        <T v="caption" color={t.muted} style={{ marginTop: space.s }}>
          Riders see the number only after the driver agrees in the app and you approve it here.
        </T>
      )}
      <ErrorText message={error} />
      <View style={{ flexDirection: 'row', gap: space.s, marginTop: space.l }}>
        <Button small title="Cancel" kind="secondary" onPress={() => { setForm(null); setError(''); }} />
        <Button small title="Save" onPress={save} busy={busy} />
      </View>
    </Card>
  );

  return (
    <View>
      <View style={{ marginBottom: space.m }}>
        <Segmented
          value={view}
          onChange={(v) => { setView(v); setForm(null); setError(''); }}
          options={[{ value: 'buses', label: 'Buses' }, { value: 'drivers', label: 'Drivers' }]}
        />
      </View>

      {!form && <Button title={view === 'buses' ? 'Add a bus' : 'Add a driver'} icon={Plus} onPress={() => open(view === 'buses' ? 'bus' : 'driver')} style={{ marginBottom: space.m }} />}
      {formCard}
      {!form && <ErrorText message={error} />}

      {view === 'buses' && buses && buses.length === 0 && <Card><T color={t.muted}>No buses yet.</T></Card>}
      {view === 'buses' && (buses ?? []).map((b) => (
        <Card key={b.id} style={{ marginBottom: space.m }}>
          <View style={{ flexDirection: 'row', alignItems: 'center' }}>
            <IconBox icon={BusFront} />
            <View style={{ flex: 1, marginLeft: space.m }}>
              <T v="strong">Bus {b.busNumber} · {b.plate}</T>
              <T v="caption" color={t.muted}>{b.capacity} seats</T>
              <Tag text={b.status === 'active' ? 'Active' : 'In maintenance'} tone={b.status === 'active' ? 'green' : 'red'} />
            </View>
            <EditButton label={`Edit bus ${b.busNumber}`} onPress={() => open('bus', b)} />
          </View>
          <Button small kind="secondary" style={{ marginTop: space.m }} disabled={busy}
            title={b.status === 'active' ? 'Put in maintenance' : 'Back in service'} onPress={() => toggleBus(b)} />
        </Card>
      ))}

      {view === 'drivers' && drivers && drivers.length === 0 && <Card><T color={t.muted}>No drivers yet.</T></Card>}
      {view === 'drivers' && (drivers ?? []).map((d) => {
        const state = phoneState(d);
        return (
          <Card key={d.id} style={{ marginBottom: space.m }}>
            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
              <IconBox icon={UserRound} />
              <View style={{ flex: 1, marginLeft: space.m }}>
                <T v="strong">{d.name}</T>
                <T v="caption" color={t.muted}>{d.username}</T>
                <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 2 }}>
                  <Phone size={13} color={t.muted} />
                  <T v="caption" color={t.muted} style={{ marginLeft: 4 }}>{d.phone ?? 'No phone number'}</T>
                </View>
                <Tag text={state.text} tone={state.tone} />
              </View>
              <EditButton label={`Edit ${d.name}`} onPress={() => open('driver', d)} />
            </View>
            {d.phone ? (
              <Button small kind="secondary" style={{ marginTop: space.m }} disabled={busy}
                title={d.sharesPhone ? 'Withdraw approval of the number' : 'Approve showing the number'} onPress={() => toggleApproval(d)} />
            ) : null}
          </Card>
        );
      })}
    </View>
  );
}
