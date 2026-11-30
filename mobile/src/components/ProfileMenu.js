import { useEffect, useState } from 'react';
import { Modal, Pressable, View } from 'react-native';
import { Eye, EyeOff, Languages, LogOut, Moon, Smartphone, Sun } from 'lucide-react-native';
import { api } from '../api';
import { radius, space, useTheme } from '../theme';
import { useLang } from '../i18n';
import { Button, ErrorText, T } from './ui';

const ROLE = { rider: 'Rider', driver: 'Driver', admin: 'Transportation office' };

/** A row of choices, e.g. Same as phone / Light / Night */
function Choices({ options, value, onChange }) {
  const { t } = useTheme();
  return (
    <View style={{ flexDirection: 'row', backgroundColor: t.surface2, borderRadius: radius.input, padding: 4 }}>
      {options.map((o) => {
        const on = value === o.value;
        const Icon = o.icon;
        return (
          <Pressable key={o.value} onPress={() => onChange(o.value)} accessibilityRole="radio" accessibilityState={{ selected: on }}
            style={{ flex: 1, paddingVertical: 10, borderRadius: 9, alignItems: 'center', backgroundColor: on ? t.surface : 'transparent' }}>
            {Icon && <Icon size={18} color={on ? t.goldText : t.muted} />}
            <T v="caption" color={on ? t.text : t.muted} style={{ marginTop: Icon ? 4 : 0, textAlign: 'center' }}>{o.label}</T>
          </Pressable>
        );
      })}
    </View>
  );
}

/**
 * The driver's own choice whether riders may see the phone number (US12). Riders see it only when the
 * transportation office has also approved it (US17), so the sheet says which of the two is missing.
 */
function PhoneChoice({ token }) {
  const { t } = useTheme();
  const { tr } = useLang();
  const [profile, setProfile] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api('/driver/profile', { token }).then(setProfile).catch((e) => setError(e.message));
  }, [token]);

  async function choose(value) {
    const consent = value === 'show';
    if (!profile || profile.phoneConsent === consent) return;
    setProfile({ ...profile, phoneConsent: consent });
    try {
      setProfile(await api('/driver/profile', { token, method: 'PATCH', body: { phoneConsent: consent } }));
      setError('');
    } catch (e) {
      setProfile(profile);
      setError(e.message);
    }
  }

  let note = '';
  if (profile && !profile.phone) note = tr('The transportation office has no phone number for you yet.');
  else if (profile?.phoneConsent && profile.phoneApproved) note = tr('Riders on your trips can see and call your number.');
  else if (profile?.phoneConsent) note = tr('Riders will see your number once the transportation office approves it.');
  else if (profile) note = tr('Riders cannot see your number.');

  return (
    <>
      <T v="label" color={t.muted} style={{ marginTop: space.xxl, marginBottom: space.s }}>{tr('My phone number for riders')}</T>
      <Choices
        value={profile ? (profile.phoneConsent ? 'show' : 'hide') : null}
        onChange={choose}
        options={[{ value: 'show', label: tr('Show'), icon: Eye }, { value: 'hide', label: tr('Hide'), icon: EyeOff }]}
      />
      {note ? <T v="caption" color={t.muted} style={{ marginTop: space.s }}>{note}</T> : null}
      <ErrorText message={error} />
    </>
  );
}

/** Profile sheet: who is logged in, light / night / same as phone, language and phone number (drivers), and log out */
export default function ProfileMenu({ visible, user, token, onClose, onLogout }) {
  const { t, pref, setPref } = useTheme();
  const { tr, rtl, lang, setLang, canChoose } = useLang();
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={{ flex: 1, direction: rtl ? 'rtl' : 'ltr' }}>
        <Pressable style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.4)' }} onPress={onClose} accessibilityLabel={tr('Close')} />
        <View style={{ backgroundColor: t.surface, borderTopLeftRadius: radius.sheet, borderTopRightRadius: radius.sheet, padding: space.xxl, paddingBottom: 40, borderWidth: t.mode === 'night' ? 1 : 0, borderColor: t.border }}>
          <View style={{ alignSelf: 'center', width: 36, height: 4, borderRadius: 2, backgroundColor: t.border, marginBottom: space.l }} />
          <T v="title1">{user?.name}</T>
          <T v="caption" color={t.muted}>{tr(ROLE[user?.role] ?? user?.role ?? '')}</T>

          {canChoose && (
            <>
              <T v="label" color={t.muted} style={{ marginTop: space.xxl, marginBottom: space.s }}>{tr('Language')}</T>
              <Choices
                value={lang}
                onChange={setLang}
                options={[{ value: 'ar', label: 'العربية', icon: Languages }, { value: 'en', label: 'English', icon: Languages }]}
              />
            </>
          )}

          <T v="label" color={t.muted} style={{ marginTop: space.xxl, marginBottom: space.s }}>{tr('Appearance')}</T>
          <Choices
            value={pref}
            onChange={setPref}
            options={[
              { value: 'system', label: tr('Same as phone'), icon: Smartphone },
              { value: 'light', label: tr('Light'), icon: Sun },
              { value: 'night', label: tr('Night'), icon: Moon },
            ]}
          />

          {visible && user?.role === 'driver' && token && <PhoneChoice token={token} />}

          <Button title={tr('Log out')} kind="danger" icon={LogOut} onPress={() => { onClose(); onLogout(); }} style={{ marginTop: space.xxl }} />
        </View>
      </View>
    </Modal>
  );
}
