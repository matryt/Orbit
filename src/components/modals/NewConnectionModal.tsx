import React, { useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { useOrbitFields } from '../../store/useOrbitStore';
import { StorageType, ConnectionProfile, SshAuthType } from '../../types';
import { storageApi } from '../../services/storageApi';
import i18n from '../../i18n';
import { parsePortInput, resolvePort } from '../../lib/portUtils';
import { open as openFileDialog } from '@tauri-apps/plugin-dialog';
import { computeSecretReuse, isSharedProfile, suggestDuplicateName } from '../../lib/profileSharing';
import { LABEL_COLORS, type LabelColor, MAX_LABEL_LENGTH, labelFields, profileLabel } from '../../lib/profileLabel';
import { LABEL_DOT_COLORS, ProfileLabelBadge } from '../profiles/ProfileLabel';
import { MAX_FOLDER_NAME_LENGTH, listFolders, resolveFolderName, validateFolderName } from '../../lib/profileFolders';
import {
  X,
  Layers,
  Cloud,
  Server,
  Lock,
  Check,
  Key,
  Fingerprint,
  FolderOpen,
  Eye,
  EyeOff,
  Activity,
  Loader2,
  CheckCircle2,
  AlertCircle,
  Terminal,
  Copy,
  ChevronDown,
  ChevronUp,
  ShieldAlert,
  Globe,
  Network,
  GitBranch,
  Boxes,
} from 'lucide-react';
import { errorMessage } from '../../i18n/errors';
import { formatLogLine } from '../../i18n/connectionLog';
import { ConnectionLogLine, LogLevel, localLogLine } from '../../lib/connectionLog';
import { logger } from '../../lib/logger';

/** Valid Kubernetes namespace name (DNS-1123 label, as checked by the backend). */
const K8S_NAME = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;

/** Text style of each connection log level. */
const LOG_LEVEL_CLASSES: Record<LogLevel, string> = {
  info: 'text-fg-muted',
  ok: 'text-emerald-600 dark:text-emerald-400 font-medium',
  warn: 'text-orange-600 dark:text-orange-400',
  error: 'text-red-600 dark:text-red-400 font-medium',
  hint: 'text-amber-700 dark:text-amber-300/90',
};

export const NewConnectionModal: React.FC = () => {
  const {
    isNewConnectionModalOpen,
    setNewConnectionModalOpen,
    addProfile,
    editingProfile,
    setEditingProfile,
    duplicatingProfile,
    setDuplicatingProfile,
    updateProfile,
    profiles,
    newConnectionFolder,
  } = useOrbitFields(
    'isNewConnectionModalOpen',
    'setNewConnectionModalOpen',
    'addProfile',
    'editingProfile',
    'setEditingProfile',
    'duplicatingProfile',
    'setDuplicatingProfile',
    'updateProfile',
    'profiles',
    'newConnectionFolder',
  );
  const { t } = useTranslation('connection');

  const [type, setType] = useState<StorageType>('sftp');
  const [name, setName] = useState('');
  const [folder, setFolder] = useState('');
  const [label, setLabel] = useState('');
  const [labelColor, setLabelColor] = useState<LabelColor>('red');
  const [confirmChanges, setConfirmChanges] = useState(false);
  const existingFolders = React.useMemo(() => listFolders(profiles), [profiles]);

  // S3 state
  const [endpoint, setEndpoint] = useState('');
  const [bucket, setBucket] = useState('');
  const [allBuckets, setAllBuckets] = useState(false);
  const [region, setRegion] = useState('eu-west-3');
  const [accessKey, setAccessKey] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [rcloneCrypt, setRcloneCrypt] = useState(false);
  const [cryptPassword, setCryptPassword] = useState('');
  const [cryptSalt, setCryptSalt] = useState('');

  // Kubernetes Fields
  const [kubeContext, setKubeContext] = useState('');
  const [namespace, setNamespace] = useState('');
  const [kubeconfigPath, setKubeconfigPath] = useState('');
  const [kubectlPath, setKubectlPath] = useState('');
  // Bumped whenever a setting changes: a test answering after that is about settings no longer
  // shown, and its result is discarded.
  const testGeneration = useRef(0);
  // A Kubernetes test is running: invalidating it also ends its loading state, and only the
  // current test may end it when it completes.
  const k8sTestPending = useRef(false);

  // SFTP state
  const [host, setHost] = useState('');
  const [port, setPort] = useState<number | ''>(22);
  const [username, setUsername] = useState('');
  const [authType, setAuthType] = useState<SshAuthType>('key');
  const [keyPath, setKeyPath] = useState('~/.ssh/id_ed25519');
  // Agent mode: optional public key restricting the agent identity, and optional socket override.
  const [agentKeyPath, setAgentKeyPath] = useState('');
  const [agentSocket, setAgentSocket] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [useSudo, setUseSudo] = useState(false);

  // Bastion (SSH Jump Host) state
  const [bastionEnabled, setBastionEnabled] = useState(false);
  const [bastionMode, setBastionMode] = useState<'profile' | 'custom'>('profile');
  const [bastionProfileId, setBastionProfileId] = useState('');
  const [bastionHost, setBastionHost] = useState('');
  const [bastionPort, setBastionPort] = useState<number | ''>(22);
  const [bastionUsername, setBastionUsername] = useState('');
  const [bastionAuthType, setBastionAuthType] = useState<SshAuthType>('key');
  const [bastionKeyPath, setBastionKeyPath] = useState('~/.ssh/id_ed25519');
  const [bastionAgentKeyPath, setBastionAgentKeyPath] = useState('');
  const [bastionAgentSocket, setBastionAgentSocket] = useState('');
  const [bastionPassphrase, setBastionPassphrase] = useState('');
  const [bastionPassword, setBastionPassword] = useState('');
  const [showBastionPassword, setShowBastionPassword] = useState(false);

  // Proxy state
  const [proxyEnabled, setProxyEnabled] = useState(false);
  const [proxyType, setProxyType] = useState<'socks5' | 'http'>('socks5');
  const [proxyHost, setProxyHost] = useState('');
  const [proxyPort, setProxyPort] = useState<number | ''>(1080);
  const [proxyUsername, setProxyUsername] = useState('');
  const [proxyPassword, setProxyPassword] = useState('');
  const [showProxyPassword, setShowProxyPassword] = useState(false);

  // Network accordion toggle
  const [showNetworkSettings, setShowNetworkSettings] = useState(false);

  // Secrets already in the OS keyring. They are never loaded into the webview: an empty field
  // keeps the stored value, typing a new one replaces it.
  const [storedSecret, setStoredSecret] = useState(false);
  const [storedBastionSecret, setStoredBastionSecret] = useState(false);
  const [storedProxySecret, setStoredProxySecret] = useState(false);
  const [storedCryptSecret, setStoredCryptSecret] = useState(false);
  const STORED_SECRET_PLACEHOLDER = t('form.storedSecretPlaceholder');

  // Shared profiles only accept local customisations (credentials, key, user...): the rest is
  // owned by the shared file and locked in the form. Duplicating a shared profile creates an
  // editable local copy instead.
  const sourceProfile = editingProfile ?? duplicatingProfile;
  const isShared = Boolean(editingProfile && isSharedProfile(editingProfile));
  const isDuplicateFromShared = Boolean(duplicatingProfile && isSharedProfile(duplicatingProfile));
  // Orphan entries cannot be used to connect, hence not as a bastion either.
  const otherSftpProfiles = profiles.filter((p) => p.type === 'sftp' && !p.orphan && p.id !== editingProfile?.id);
  const effectiveBastionMode = otherSftpProfiles.length > 0 ? bastionMode : 'custom';
  const {
    main: canReuseMainSecret,
    bastion: canReuseBastionSecret,
    proxy: canReuseProxySecret,
  } = computeSecretReuse({
    source: sourceProfile,
    isEdit: Boolean(editingProfile),
    storedMain: storedSecret,
    storedBastion: storedBastionSecret,
    storedProxy: storedProxySecret,
    type,
    endpoint,
    accessKey,
    host,
    port: resolvePort(port, 22),
    username,
    authType,
    keyPath,
    bastionEnabled,
    bastionMode: effectiveBastionMode,
    bastionHost,
    bastionPort: resolvePort(bastionPort, 22),
    bastionUsername,
    bastionAuthType,
    bastionKeyPath,
    proxyEnabled,
    proxyType,
    proxyHost,
    proxyPort: resolvePort(proxyPort, proxyType === 'http' ? 8080 : 1080),
    proxyUsername,
  });
  // A saved bastion that became orphan (or was deleted) must be replaced explicitly: never switch
  // silently to another server.
  const bastionProfileUnavailable =
    effectiveBastionMode === 'profile' && Boolean(bastionProfileId) && !otherSftpProfiles.some((p) => p.id === bastionProfileId);
  // Shared profiles skip bastion validation: the bastion comes from the shared file and is locked
  // here; an unusable one is refused at connection time with an explicit error.
  const BASTION_UNAVAILABLE_MESSAGE = t('bastion.unavailableError');

  // One bucket only: each bucket could have its own passwords.
  const cryptEnabled = type === 's3' && rcloneCrypt && !allBuckets;
  // The password and the salt go together: typing one of them replaces both.
  const canReuseCryptSecret =
    storedCryptSecret && (Boolean(editingProfile) || bucket.trim() === (duplicatingProfile?.bucket ?? '').trim());
  const keepsCryptSecret = canReuseCryptSecret && !cryptPassword && !cryptSalt;
  const cryptPasswordMissing = cryptEnabled && !cryptPassword && !keepsCryptSecret;

  // Test state & logs
  const [isTesting, setIsTesting] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const [copiedLogs, setCopiedLogs] = useState(false);
  const [testResult, setTestResult] = useState<{
    type: 'success' | 'error';
    message: string;
    logs?: ConnectionLogLine[];
  } | null>(null);

  // Populate fields when editing or duplicating an existing profile
  React.useEffect(() => {
    let cancelled = false;
    const target = editingProfile ?? duplicatingProfile;

    invalidateTest();
    setIsTesting(false);
    setShowLogs(false);

    if (target) {
      setType(target.type);
      setName(
        editingProfile
          ? target.name
          : suggestDuplicateName(target.name, profiles, {
              copyLabel: t('duplicate.copyLabel'),
              fallbackName: t('duplicate.fallbackName'),
            })
      );
      setFolder(target.folder || '');
      setLabel(target.label || '');
      setLabelColor(profileLabel(target)?.color ?? 'red');
      setConfirmChanges(Boolean(target.confirmChanges));
      setEndpoint(target.endpoint || '');
      setBucket(target.bucket || '');
      setAllBuckets(Boolean(target.allBuckets));
      setRcloneCrypt(Boolean(target.rcloneCrypt));
      setCryptPassword('');
      setCryptSalt('');
      setStoredCryptSecret(false);
      if (target.type === 's3' && target.rcloneCrypt) {
        storageApi.hasSecret(`${target.id}:crypt`).then((has) => {
          if (!cancelled) setStoredCryptSecret(has);
        });
      }
      setRegion(target.region || 'eu-west-3');
      setAccessKey(target.accessKey || '');
      setKubeContext(target.kubeContext || '');
      setNamespace(target.namespace || '');
      setKubeconfigPath(target.kubeconfigPath || '');
      setKubectlPath(target.kubectlPath || '');
      setHost(target.host || '');
      setPort(target.port || 22);
      setUsername(target.username || '');
      const profileAuth = target.authType || 'key';
      setAuthType(profileAuth);
      setKeyPath(profileAuth === 'key' && target.keyPath ? target.keyPath : '~/.ssh/id_ed25519');
      setAgentKeyPath(profileAuth === 'agent' ? target.keyPath || '' : '');
      setAgentSocket(target.agentSocket || '');
      setUseSudo(Boolean(target.useSudo));
      setSecretKey('');
      setPassword('');
      setPassphrase('');
      setStoredSecret(false);
      setStoredBastionSecret(false);
      setStoredProxySecret(false);
      if (target.type === 's3' || target.authType !== 'agent') {
        storageApi.hasSecret(target.id).then((has) => {
          if (!cancelled) setStoredSecret(has);
        });
      }

      if (target.bastion?.enabled) {
        setBastionEnabled(true);
        if (target.bastion.profileId) {
          setBastionMode('profile');
          setBastionProfileId(target.bastion.profileId);
        } else {
          setBastionMode('custom');
          setBastionHost(target.bastion.host || '');
          setBastionPort(target.bastion.port || 22);
          setBastionUsername(target.bastion.username || '');
          const bastionAuth = target.bastion.authType || 'key';
          setBastionAuthType(bastionAuth);
          setBastionKeyPath(
            bastionAuth === 'key' && target.bastion.keyPath ? target.bastion.keyPath : '~/.ssh/id_ed25519'
          );
          setBastionAgentKeyPath(bastionAuth === 'agent' ? target.bastion.keyPath || '' : '');
          setBastionAgentSocket(bastionAuth === 'agent' ? target.bastion.agentSocket || '' : '');
        }
        setShowNetworkSettings(true);
        setBastionPassword('');
        setBastionPassphrase('');
        if (!target.bastion.profileId && target.bastion.authType !== 'agent') {
          storageApi.hasSecret(`${target.id}:bastion`).then((has) => {
            if (!cancelled) setStoredBastionSecret(has);
          });
        }
      } else {
        setBastionEnabled(false);
        setBastionMode('profile');
        setBastionProfileId('');
        setBastionHost('');
        setBastionPort(22);
        setBastionUsername('');
        setBastionAuthType('key');
        setBastionKeyPath('~/.ssh/id_ed25519');
        setBastionAgentKeyPath('');
        setBastionAgentSocket('');
        setBastionPassphrase('');
        setBastionPassword('');
      }

      if (target.proxy?.enabled) {
        setProxyEnabled(true);
        setProxyType(target.proxy.proxyType || 'socks5');
        setProxyHost(target.proxy.host || '');
        setProxyPort(target.proxy.port || (target.proxy.proxyType === 'http' ? 8080 : 1080));
        setProxyUsername(target.proxy.username || '');
        setShowNetworkSettings(true);
        setProxyPassword('');
        storageApi.hasSecret(`${target.id}:proxy`).then((has) => {
          if (!cancelled) setStoredProxySecret(has);
        });
      } else {
        setProxyEnabled(false);
        setProxyType('socks5');
        setProxyHost('');
        setProxyPort(1080);
        setProxyUsername('');
        setProxyPassword('');
      }
    } else {
      setType('sftp');
      setName('');
      setFolder(newConnectionFolder || '');
      setLabel('');
      setLabelColor('red');
      setConfirmChanges(false);
      setEndpoint('');
      setBucket('');
      setAllBuckets(false);
      setRcloneCrypt(false);
      setCryptPassword('');
      setCryptSalt('');
      setStoredCryptSecret(false);
      setRegion('eu-west-3');
      setAccessKey('');
      setSecretKey('');
      setKubeContext('');
      setNamespace('');
      setKubeconfigPath('');
      setKubectlPath('');
      setHost('');
      setPort(22);
      setUsername('');
      setAuthType('key');
      setKeyPath('~/.ssh/id_ed25519');
      setAgentKeyPath('');
      setAgentSocket('');
      setPassphrase('');
      setPassword('');
      setUseSudo(false);
      setBastionEnabled(false);
      setBastionMode('profile');
      setBastionProfileId('');
      setBastionHost('');
      setBastionPort(22);
      setBastionUsername('');
      setBastionAuthType('key');
      setBastionKeyPath('~/.ssh/id_ed25519');
      setBastionAgentKeyPath('');
      setBastionAgentSocket('');
      setBastionPassphrase('');
      setBastionPassword('');
      setProxyEnabled(false);
      setProxyType('socks5');
      setProxyHost('');
      setProxyPort(1080);
      setProxyUsername('');
      setProxyPassword('');
      setStoredSecret(false);
      setStoredBastionSecret(false);
      setStoredProxySecret(false);
      setShowNetworkSettings(false);
    }

    return () => {
      cancelled = true;
    };
  }, [editingProfile, duplicatingProfile, isNewConnectionModalOpen, newConnectionFolder]);

  if (!isNewConnectionModalOpen) return null;

  const handleClose = () => {
    setIsTesting(false);
    invalidateTest();
    setShowLogs(false);
    setEditingProfile(null);
    setDuplicatingProfile(null);
    setNewConnectionModalOpen(false);
  };

  /** Key path sent for the selected method: private key, optional agent public key, or none. */
  const effectiveKeyPath = (): string | undefined =>
    authType === 'key' ? keyPath.trim() || undefined : authType === 'agent' ? agentKeyPath.trim() || undefined : undefined;
  const effectiveBastionKeyPath = (): string | undefined =>
    bastionAuthType === 'key'
      ? bastionKeyPath.trim() || undefined
      : bastionAuthType === 'agent'
        ? bastionAgentKeyPath.trim() || undefined
        : undefined;
  const effectiveAgentSocket = (): string | undefined =>
    authType === 'agent' ? agentSocket.trim() || undefined : undefined;
  const effectiveBastionAgentSocket = (): string | undefined =>
    bastionAuthType === 'agent' ? bastionAgentSocket.trim() || undefined : undefined;

  const handleBrowseKey = async () => {
    try {
      const selected = await openFileDialog({
        multiple: false,
        directory: false,
        title: t('sftp.keyDialogTitle'),
      });
      if (selected && typeof selected === 'string') {
        setKeyPath(selected);
        invalidateTest();
      }
    } catch (err) {
      logger.warn('Dialog not available in browser mode:', err);
    }
  };

  const handleBrowseAgentKey = async () => {
    try {
      const selected = await openFileDialog({
        multiple: false,
        directory: false,
        title: t('sftp.agentKeyDialogTitle'),
      });
      if (selected && typeof selected === 'string') {
        setAgentKeyPath(selected);
        invalidateTest();
      }
    } catch (err) {
      logger.warn('Dialog not available in browser mode:', err);
    }
  };

  const handleBrowseBastionKey = async () => {
    try {
      const selected = await openFileDialog({
        multiple: false,
        directory: false,
        title: t('bastion.keyDialogTitle'),
      });
      if (selected && typeof selected === 'string') {
        setBastionKeyPath(selected);
        invalidateTest();
      }
    } catch (err) {
      logger.warn('Dialog not available in browser mode:', err);
    }
  };

  function invalidateTest() {
    testGeneration.current += 1;
    setTestResult(null);
    if (k8sTestPending.current) {
      k8sTestPending.current = false;
      setIsTesting(false);
    }
  }

  const handleBrowseK8sFile = async (setter: (value: string) => void, title: string) => {
    try {
      const selected = await openFileDialog({ multiple: false, directory: false, title });
      if (selected && typeof selected === 'string') {
        setter(selected);
        invalidateTest();
      }
    } catch (err) {
      logger.warn('Dialog not available in browser mode:', err);
    }
  };

  const handleTestConnection = async () => {
    invalidateTest();
    setShowLogs(false);

    if (type === 'k8s') {
      const generation = testGeneration.current;
      const current = () => generation === testGeneration.current;
      k8sTestPending.current = true;
      setIsTesting(true);
      try {
        const res = await storageApi.testK8sConnection({
          profile_id: editingProfile?.id || `test-${Date.now()}`,
          ...k8sFields(),
        });
        if (!current()) return;
        setTestResult({ type: res.success ? 'success' : 'error', message: res.message, logs: res.logs });
        if (!res.success) setShowLogs(true);
      } catch (err: any) {
        if (!current()) return;
        setTestResult({
          type: 'error',
          message: errorMessage(err),
          logs: [localLogLine('error', 'unexpected_error', { detail: errorMessage(err) })],
        });
        setShowLogs(true);
      } finally {
        if (current()) {
          k8sTestPending.current = false;
          setIsTesting(false);
        }
      }
      return;
    }

    if (type === 's3') {
      if (!allBuckets && !bucket.trim()) {
        setTestResult({
          type: 'error',
          message: t('validation.bucketRequired'),
          logs: [localLogLine('error', 'validation.bucket_required')],
        });
        return;
      }
      if (!accessKey.trim()) {
        setTestResult({
          type: 'error',
          message: t('validation.accessKeyRequired'),
          logs: [localLogLine('error', 'validation.access_key_required')],
        });
        return;
      }

      if (cryptPasswordMissing) {
        setTestResult({
          type: 'error',
          message: t('validation.cryptPasswordRequired'),
          logs: [localLogLine('error', 'validation.crypt_password_required')],
        });
        return;
      }

      setIsTesting(true);
      try {
        // The backend reads every blank secret of that profile: never let it use a secret key
        // saved for another endpoint.
        const reusesDuplicatedSecret = secretKey.trim() ? cryptEnabled && keepsCryptSecret : canReuseMainSecret;
        const testProfileId =
          editingProfile?.id ||
          (duplicatingProfile && reusesDuplicatedSecret ? duplicatingProfile.id : undefined) ||
          `test-${Date.now()}`;
        const res = await storageApi.testS3Connection({
          profile_id: testProfileId,
          endpoint: endpoint.trim() || undefined,
          bucket: allBuckets ? '' : bucket.trim(),
          allBuckets,
          region: region.trim() || undefined,
          accessKey: accessKey.trim(),
          secretKey: secretKey.trim() || undefined,
          rcloneCrypt: cryptEnabled,
          cryptPassword: cryptEnabled ? cryptPassword || undefined : undefined,
          cryptSalt: cryptEnabled ? cryptSalt || undefined : undefined,
        });

        setTestResult({
          type: res.success ? 'success' : 'error',
          message: res.message,
          logs: res.logs,
        });

        if (!res.success) {
          setShowLogs(true);
        }
      } catch (err: any) {
        setTestResult({
          type: 'error',
          message: errorMessage(err, t('validation.s3Unreachable')),
          logs: [localLogLine('error', 'unexpected_error', { detail: errorMessage(err) })],
        });
        setShowLogs(true);
      } finally {
        setIsTesting(false);
      }
      return;
    }

    if (!host.trim()) {
      setTestResult({
        type: 'error',
        message: t('validation.hostRequired'),
        logs: [localLogLine('error', 'validation.host_required')],
      });
      return;
    }
    if (!username.trim()) {
      setTestResult({
        type: 'error',
        message: t('validation.usernameRequired'),
        logs: [localLogLine('error', 'validation.username_required')],
      });
      return;
    }

    if (!isShared && bastionEnabled && bastionProfileUnavailable) {
      setTestResult({ type: 'error', message: BASTION_UNAVAILABLE_MESSAGE });
      return;
    }

    if (!isShared && bastionEnabled && effectiveBastionMode === 'custom' && !bastionHost.trim()) {
      setTestResult({
        type: 'error',
        message: t('validation.bastionHostRequired'),
        logs: [localLogLine('error', 'validation.bastion_host_required')],
      });
      return;
    }

    if (proxyEnabled && !proxyHost.trim()) {
      setTestResult({
        type: 'error',
        message: t('validation.proxyHostRequired'),
        logs: [localLogLine('error', 'validation.proxy_host_required')],
      });
      return;
    }

    setIsTesting(true);

    try {
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(t('validation.timeout'))), 90000)
      );

      let bastionParam = undefined;
      if (bastionEnabled) {
        const effectiveBastionPid = effectiveBastionMode === 'profile' ? (bastionProfileId || otherSftpProfiles[0]?.id) : undefined;
        if (effectiveBastionMode === 'profile' && effectiveBastionPid) {
          bastionParam = {
            enabled: true,
            profileId: effectiveBastionPid,
          };
        } else if (bastionHost.trim()) {
          bastionParam = {
            enabled: true,
            host: bastionHost.trim(),
            port: resolvePort(bastionPort, 22),
            username: bastionUsername.trim(),
            authType: bastionAuthType,
            keyPath: effectiveBastionKeyPath(),
            agentSocket: effectiveBastionAgentSocket(),
            password: bastionAuthType === 'password' ? bastionPassword.trim() || undefined : undefined,
            passphrase: bastionAuthType === 'key' ? bastionPassphrase.trim() || undefined : undefined,
          };
        }
      }

      let proxyParam = undefined;
      if (proxyEnabled && proxyHost.trim()) {
        proxyParam = {
          enabled: true,
          proxyType,
          host: proxyHost.trim(),
          port: resolvePort(proxyPort, proxyType === 'http' ? 8080 : 1080),
          username: proxyUsername.trim() || undefined,
          password: proxyPassword.trim() || undefined,
        };
      }

      const res = await Promise.race([
        storageApi.testSftp({
          profile_id: editingProfile?.id || `test-${Date.now()}`,
          host: host.trim(),
          port: resolvePort(port, 22),
          username: username.trim(),
          auth_type: authType,
          // Empty: the backend falls back to the secret stored for the compatible source profile.
          password: authType === 'password' ? password.trim() || undefined : undefined,
          key_path: effectiveKeyPath(),
          passphrase: authType === 'key' ? passphrase.trim() || undefined : undefined,
          agent_socket: effectiveAgentSocket(),
          use_sudo: useSudo,
          bastion: bastionParam,
          proxy: proxyParam,
          ...(sourceProfile
            ? {
                secret_profile_id: canReuseMainSecret ? sourceProfile.id : '',
                bastion_secret_profile_id: canReuseBastionSecret ? sourceProfile.id : '',
                proxy_secret_profile_id: canReuseProxySecret ? sourceProfile.id : '',
              }
            : {}),
        }),
        timeoutPromise,
      ]);

      setTestResult({
        type: res.success ? 'success' : 'error',
        message: res.message,
        logs: res.logs,
      });

      // Auto-expand logs if error occurred to help the user diagnose immediately
      if (!res.success) {
        setShowLogs(true);
      }
    } catch (err: any) {
      setTestResult({
        type: 'error',
        message: errorMessage(err, t('validation.sftpUnreachable')),
        logs: [localLogLine('error', 'unexpected_error', { detail: errorMessage(err) })],
      });
      setShowLogs(true);
    } finally {
      setIsTesting(false);
    }
  };

  const handleCopyLogs = () => {
    if (!testResult?.logs) return;
    navigator.clipboard.writeText(testResult.logs.map(formatLogLine).join('\n'));
    setCopiedLogs(true);
    setTimeout(() => setCopiedLogs(false), 2000);
  };

  /** Kubernetes settings of the form, blank fields left out. */
  const k8sFields = () => ({
    kubeContext: kubeContext.trim() || undefined,
    namespace: namespace.trim() || undefined,
    kubeconfigPath: kubeconfigPath.trim() || undefined,
    kubectlPath: kubectlPath.trim() || undefined,
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;

    const folderError = validateFolderName(folder);
    if (folderError) {
      setTestResult({ type: 'error', message: i18n.t(folderError.key, folderError.params) });
      return;
    }
    const resolvedFolder = resolveFolderName(folder, existingFolders);

    if (type === 's3' && !allBuckets && !bucket.trim()) {
      setTestResult({
        type: 'error',
        message: t('validation.bucketRequired'),
      });
      return;
    }

    // An existing profile (shared, imported) can be edited before its password is known.
    if (cryptPasswordMissing && (!editingProfile || cryptSalt)) {
      setTestResult({ type: 'error', message: t('validation.cryptPasswordRequired') });
      return;
    }

    if (type === 'sftp') {
      if (!isShared && bastionEnabled && bastionProfileUnavailable) {
        setShowNetworkSettings(true);
        setTestResult({ type: 'error', message: BASTION_UNAVAILABLE_MESSAGE });
        return;
      }
      if (!isShared && bastionEnabled && effectiveBastionMode === 'custom' && !bastionHost.trim()) {
        setShowNetworkSettings(true);
        setTestResult({
          type: 'error',
          message: t('validation.bastionHostRequired'),
          logs: [localLogLine('error', 'validation.bastion_host_required')],
        });
        return;
      }
      if (proxyEnabled && !proxyHost.trim()) {
        setShowNetworkSettings(true);
        setTestResult({
          type: 'error',
          message: t('validation.proxyHostRequired'),
          logs: [localLogLine('error', 'validation.proxy_host_required')],
        });
        return;
      }
    }

    if (type === 'k8s' && namespace.trim() && !K8S_NAME.test(namespace.trim())) {
      setTestResult({ type: 'error', message: t('k8s.invalidNamespace') });
      return;
    }

    const secret =
      type === 'k8s'
        ? ''
        : type === 's3'
        ? secretKey.trim()
        : authType === 'key'
          ? passphrase.trim()
          : authType === 'password'
            ? password.trim()
            : '';

    let bastionConfig = undefined;
    let bastionSecretToSave: string | undefined = undefined;
    if (type === 'sftp') {
      if (bastionEnabled) {
        const effectiveBastionPid = effectiveBastionMode === 'profile' ? (bastionProfileId || otherSftpProfiles[0]?.id) : undefined;
        if (effectiveBastionMode === 'profile' && effectiveBastionPid) {
          bastionConfig = {
            enabled: true,
            profileId: effectiveBastionPid,
          };
          bastionSecretToSave = '';
        } else if (bastionHost.trim()) {
          bastionConfig = {
            enabled: true,
            host: bastionHost.trim(),
            port: resolvePort(bastionPort, 22),
            username: bastionUsername.trim(),
            authType: bastionAuthType,
            keyPath: effectiveBastionKeyPath(),
            agentSocket: effectiveBastionAgentSocket(),
          };
          bastionSecretToSave =
            bastionAuthType === 'password'
              ? bastionPassword.trim()
              : bastionAuthType === 'key'
                ? bastionPassphrase.trim()
                : '';
          // Empty field with the same auth type: keep the secret already in the keyring.
          if (
            bastionSecretToSave === '' &&
            canReuseBastionSecret
          ) {
            bastionSecretToSave = undefined;
          }
        }
      } else {
        bastionSecretToSave = '';
      }
    }

    let proxyConfig = undefined;
    let proxySecretToSave: string | undefined = undefined;
    if (type === 'sftp') {
      if (proxyEnabled && proxyHost.trim()) {
        proxyConfig = {
          enabled: true,
          proxyType,
          host: proxyHost.trim(),
          port: resolvePort(proxyPort, proxyType === 'http' ? 8080 : 1080),
          username: proxyUsername.trim() || undefined,
        };
        proxySecretToSave = proxyPassword.trim();
        if (proxySecretToSave === '' && canReuseProxySecret) proxySecretToSave = undefined;
      } else {
        proxySecretToSave = '';
      }
    }

    const cryptSecrets = cryptEnabled && cryptPassword ? { password: cryptPassword, salt: cryptSalt } : undefined;

    if (editingProfile) {
      // The sidebar may have moved the profile while the form was open: keep that move unless
      // the folder field itself was edited.
      const folderUntouched = folder.trim() === (editingProfile.folder ?? '').trim();
      const live = profiles.find((p) => p.id === editingProfile.id);
      // Same for the label and the confirmation, which a shared file may also have changed. An
      // untouched label is kept as written there (e.g. without a color), not customised.
      const labelUntouched =
        label === (editingProfile.label ?? '') && labelColor === (profileLabel(editingProfile)?.color ?? 'red');
      const updatedProfile: ConnectionProfile = {
        ...editingProfile,
        name: name.trim(),
        folder: folderUntouched ? live?.folder : resolvedFolder,
        label: undefined,
        labelColor: undefined,
        confirmChanges: undefined,
        ...labelFields({ label, labelColor, confirmChanges }),
        ...(labelUntouched ? { label: live?.label, labelColor: live?.labelColor } : {}),
        ...(confirmChanges === Boolean(editingProfile.confirmChanges) ? { confirmChanges: live?.confirmChanges } : {}),
        type,
        ...(type === 'k8s'
          ? {
            ...k8sFields(),
            endpoint: undefined,
            bucket: undefined,
            allBuckets: undefined,
            rcloneCrypt: undefined,
            region: undefined,
            accessKey: undefined,
            host: undefined,
            port: undefined,
            username: undefined,
            authType: undefined,
            keyPath: undefined,
            agentSocket: undefined,
            useSudo: undefined,
            bastion: undefined,
            proxy: undefined,
          }
          : type === 's3'
          ? {
            kubeContext: undefined,
            namespace: undefined,
            kubeconfigPath: undefined,
            kubectlPath: undefined,
            endpoint: endpoint.trim() || undefined,
            bucket: allBuckets ? undefined : bucket.trim() || undefined,
            allBuckets: allBuckets || undefined,
            rcloneCrypt: cryptEnabled || undefined,
            region: region.trim() || undefined,
            accessKey: accessKey.trim() || undefined,
            host: undefined,
            port: undefined,
            username: undefined,
            authType: undefined,
            keyPath: undefined,
            agentSocket: undefined,
            bastion: undefined,
            proxy: undefined,
          }
          : {
            host: host.trim(),
            port: resolvePort(port, 22),
            username: username.trim(),
            authType,
            keyPath: effectiveKeyPath(),
            agentSocket: effectiveAgentSocket(),
            useSudo,
            bastion: bastionConfig,
            proxy: proxyConfig,
            endpoint: undefined,
            bucket: undefined,
            allBuckets: undefined,
            rcloneCrypt: undefined,
            region: undefined,
            accessKey: undefined,
            kubeContext: undefined,
            namespace: undefined,
            kubeconfigPath: undefined,
            kubectlPath: undefined,
          }),
      };
      // Switching to agent auth (or to Kubernetes, which keeps no secret) drops any
      // password/passphrase left in the OS keyring.
      const secretUpdate = (type === 'sftp' && authType === 'agent') || type === 'k8s' ? '' : secret || undefined;
      try {
        // Decryption turned off: its passwords are of no use anymore.
        const dropsCryptSecrets = Boolean(editingProfile.rcloneCrypt) && !cryptEnabled;
        await updateProfile(
          updatedProfile,
          secretUpdate,
          bastionSecretToSave,
          proxySecretToSave,
          dropsCryptSecrets ? { password: '', salt: '' } : cryptSecrets
        );
        handleClose();
      } catch (err: any) {
        setTestResult({
          type: 'error',
          message: t('validation.saveFailed', { error: errorMessage(err) }),
        });
      }
    } else {
      const newProfile: ConnectionProfile = {
        id: `prof-${Date.now()}`,
        name: name.trim(),
        ...(resolvedFolder ? { folder: resolvedFolder } : {}),
        ...labelFields({ label, labelColor, confirmChanges }),
        type,
        status: 'idle',
        isFavorite: duplicatingProfile ? duplicatingProfile.isFavorite : true,
        ...(type === 'k8s'
          ? k8sFields()
          : type === 's3'
          ? {
            endpoint: endpoint.trim() || undefined,
            bucket: allBuckets ? undefined : bucket.trim() || undefined,
            allBuckets: allBuckets || undefined,
            rcloneCrypt: cryptEnabled || undefined,
            region: region.trim() || undefined,
            accessKey: accessKey.trim() || undefined,
          }
          : {
            host: host.trim(),
            port: resolvePort(port, 22),
            username: username.trim(),
            authType,
            keyPath: effectiveKeyPath(),
            agentSocket: effectiveAgentSocket(),
            useSudo,
            bastion: bastionConfig,
            proxy: proxyConfig,
          }),
      };
      const copySecretsFrom = duplicatingProfile
        ? {
            main: !secret && canReuseMainSecret ? duplicatingProfile.id : undefined,
            bastion:
              bastionEnabled &&
              effectiveBastionMode === 'custom' &&
              bastionSecretToSave === undefined &&
              canReuseBastionSecret
                ? `${duplicatingProfile.id}:bastion`
                : undefined,
            proxy:
              proxyEnabled && proxyHost.trim() && proxySecretToSave === undefined && canReuseProxySecret
                ? `${duplicatingProfile.id}:proxy`
                : undefined,
            cryptProfileId: cryptEnabled && keepsCryptSecret ? duplicatingProfile.id : undefined,
          }
        : undefined;
      try {
        await addProfile(newProfile, secret || undefined, bastionSecretToSave, proxySecretToSave, copySecretsFrom, cryptSecrets);
        handleClose();
      } catch (err: any) {
        setTestResult({
          type: 'error',
          message: t('validation.saveFailed', { error: errorMessage(err) }),
        });
      }
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-150">
      <div className="w-full max-w-lg bg-surface-elevated border border-border-light rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="h-12 px-5 border-b border-border-subtle flex items-center justify-between bg-surface-muted/60 select-none flex-shrink-0">
          <h2 className="text-sm font-semibold text-fg">
            {isShared
              ? t('modal.titleCustomizeShared')
              : editingProfile
                ? t('modal.titleEdit')
                : duplicatingProfile
                  ? t('modal.titleDuplicate')
                  : t('modal.titleNew')}
          </h2>
          <button
            onClick={handleClose}
            className="p-1.5 rounded-md hover:bg-fill-hover text-fg-muted hover:text-fg transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Form Body with scroll if needed */}
        <form onSubmit={handleSubmit} className="p-5 space-y-4 overflow-y-auto flex-1">
          {isShared && (
            <div className="flex items-start gap-2 p-2.5 rounded-lg bg-indigo-500/10 border border-indigo-500/25 text-[11px] text-indigo-800 dark:text-indigo-200">
              <GitBranch className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
              <p className="leading-relaxed">
                <Trans
                  t={t}
                  i18nKey="modal.sharedNotice"
                  values={{ source: editingProfile?.sharedSource }}
                  components={{ source: <span className="font-mono break-all" /> }}
                />
              </p>
            </div>
          )}

          {isDuplicateFromShared && duplicatingProfile && (
            <div className="flex items-start gap-2 p-2.5 rounded-lg bg-indigo-500/10 border border-indigo-500/25 text-[11px] text-indigo-800 dark:text-indigo-200">
              <GitBranch className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
              <p className="leading-relaxed">
                <Trans
                  t={t}
                  i18nKey="modal.duplicateFromSharedNotice"
                  values={{ name: duplicatingProfile.name }}
                  components={{ name: <span className="font-semibold" /> }}
                />
              </p>
            </div>
          )}

          {/* Protocol Switcher */}
          <fieldset disabled={isShared} className="space-y-4 min-w-0 disabled:opacity-60">
          <div className="grid grid-cols-3 gap-2 p-1 bg-surface-muted rounded-lg border border-border-subtle">
            <button
              type="button"
              onClick={() => {
                setType('sftp');
                invalidateTest();
              }}
              className={`flex items-center justify-center gap-2 py-1.5 rounded-md text-xs font-medium transition-all ${type === 'sftp'
                  ? 'bg-sky-500/15 dark:bg-sky-500/20 text-sky-700 dark:text-sky-300 border border-sky-500/35 dark:border-sky-500/30 shadow-sm'
                  : 'text-fg-muted hover:text-fg hover:bg-fill-subtle border border-transparent'
                }`}
            >
              <Server className={`w-4 h-4 ${type === 'sftp' ? 'text-sky-600 dark:text-sky-400' : 'text-fg-muted'}`} />
              <span>SFTP (SSH)</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setType('s3');
                invalidateTest();
              }}
              className={`flex items-center justify-center gap-2 py-1.5 rounded-md text-xs font-medium transition-all ${type === 's3'
                  ? 'bg-amber-500/15 dark:bg-amber-500/20 text-amber-700 dark:text-amber-300 border border-amber-500/35 dark:border-amber-500/30 shadow-sm'
                  : 'text-fg-muted hover:text-fg hover:bg-fill-subtle border border-transparent'
                }`}
            >
              <Cloud className={`w-4 h-4 ${type === 's3' ? 'text-amber-600 dark:text-amber-400' : 'text-fg-muted'}`} />
              <span>Amazon S3 / R2 / MinIO</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setType('k8s');
                invalidateTest();
              }}
              className={`flex items-center justify-center gap-2 py-1.5 rounded-md text-xs font-medium transition-all ${type === 'k8s'
                  ? 'bg-violet-500/15 dark:bg-violet-500/20 text-violet-700 dark:text-violet-300 border border-violet-500/35 dark:border-violet-500/30 shadow-sm'
                  : 'text-fg-muted hover:text-fg hover:bg-fill-subtle border border-transparent'
                }`}
            >
              <Boxes className={`w-4 h-4 ${type === 'k8s' ? 'text-violet-600 dark:text-violet-400' : 'text-fg-muted'}`} />
              <span>Kubernetes</span>
            </button>
          </div>

          </fieldset>

          {/* Profile Name */}
          <div>
            <label className="block text-xs font-medium text-fg-secondary mb-1.5">
              {t('form.name.label')}
            </label>
            <input
              type="text"
              required
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('form.name.placeholder')}
              className="w-full bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-indigo-500/50"
            />
          </div>

          {/* Sidebar folder */}
          <div>
            <label htmlFor="connection-folder" className="block text-xs font-medium text-fg-secondary mb-1.5">
              <Trans
                t={t}
                i18nKey="form.folder.label"
                components={{ muted: <span className="text-fg-subtle font-normal" /> }}
              />
            </label>
            <input
              id="connection-folder"
              type="text"
              list="connection-folder-options"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              maxLength={MAX_FOLDER_NAME_LENGTH}
              value={folder}
              onChange={(e) => setFolder(e.target.value)}
              placeholder={
                existingFolders.length
                  ? t('form.folder.placeholderExample', { folder: existingFolders[0] })
                  : t('form.folder.placeholder')
              }
              className="w-full bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-indigo-500/50"
            />
            <datalist id="connection-folder-options">
              {existingFolders.map((f) => (
                <option key={f} value={f} />
              ))}
            </datalist>
          </div>

          {/* Label and confirmation */}
          <div className="space-y-3">
            <div>
              <div className="flex items-center gap-2 mb-1.5">
                <label htmlFor="connection-label" className="text-xs font-medium text-fg-secondary">
                  <Trans
                    t={t}
                    i18nKey="form.label.label"
                    components={{ muted: <span className="text-fg-subtle font-normal" /> }}
                  />
                </label>
                <ProfileLabelBadge profile={{ name, label, labelColor }} />
              </div>
              <div className="flex items-center gap-3">
                <input
                  id="connection-label"
                  type="text"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  maxLength={MAX_LABEL_LENGTH}
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder={t('form.label.placeholder')}
                  className="flex-1 min-w-0 bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-indigo-500/50"
                />
                <div role="radiogroup" aria-label={t('form.label.color')} className="flex items-center gap-1.5">
                  {LABEL_COLORS.map((color) => (
                    <label key={color} title={t(`form.label.colors.${color}`)} className="cursor-pointer">
                      <input
                        type="radio"
                        name="connection-label-color"
                        aria-label={t(`form.label.colors.${color}`)}
                        checked={labelColor === color}
                        onChange={() => setLabelColor(color)}
                        className="peer sr-only"
                      />
                      <span
                        className={`block h-5 w-5 rounded-full ring-offset-2 ring-offset-surface-elevated peer-checked:ring-2 peer-checked:ring-fg-muted peer-focus-visible:ring-2 peer-focus-visible:ring-indigo-500 ${LABEL_DOT_COLORS[color]}`}
                      />
                    </label>
                  ))}
                </div>
              </div>
            </div>
            <div className="flex items-start justify-between gap-3">
              <div className="flex-1">
                <span id="confirm-changes-label" className="text-xs font-medium text-fg-secondary">
                  {t('form.confirmChanges.label')}
                </span>
                <p className="text-[11px] text-fg-subtle mt-0.5">{t('form.confirmChanges.hint')}</p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={confirmChanges}
                aria-labelledby="confirm-changes-label"
                onClick={() => setConfirmChanges((v) => !v)}
                className={`relative mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60 ${confirmChanges ? 'bg-indigo-600' : 'bg-zinc-300 dark:bg-zinc-700'}`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${confirmChanges ? 'translate-x-4' : 'translate-x-0.5'}`}
                />
              </button>
            </div>
          </div>

          {type === 'k8s' ? (
            <>
            <fieldset disabled={isShared} className="space-y-4 min-w-0 disabled:opacity-60">
              <p className="text-[11px] text-fg-subtle rounded-md border border-border-subtle bg-surface-muted/50 px-3 py-2">
                {t('k8s.intro')}
              </p>
              <div>
                <label className="block text-xs font-medium text-fg-secondary mb-1.5">
                  {t('k8s.contextLabel')}
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    value={kubeContext}
                    onChange={(e) => {
                      setKubeContext(e.target.value);
                      invalidateTest();
                    }}
                    placeholder={t('k8s.contextPlaceholder')}
                    className="w-full bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-indigo-500/50 font-mono"
                  />
                </div>
                <p className="mt-1 text-[11px] text-fg-subtle">{t('k8s.contextHint')}</p>
              </div>
              <div>
                <label className="block text-xs font-medium text-fg-secondary mb-1.5">
                  {t('k8s.namespaceLabel')}
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    value={namespace}
                    onChange={(e) => {
                      setNamespace(e.target.value);
                      invalidateTest();
                    }}
                    placeholder={t('k8s.namespacePlaceholder')}
                    className="w-full bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-indigo-500/50 font-mono"
                  />
                </div>
                <p className="mt-1 text-[11px] text-fg-subtle">{t('k8s.namespaceHint')}</p>
              </div>
            </fieldset>
            {/* Local executables and credentials: never taken from a shared file, so they stay
                editable (as a local customisation) on shared profiles. */}
            <div className="space-y-4 min-w-0">
              {isShared && (
                <p className="text-[11px] text-fg-subtle">{t('k8s.localPathsHint')}</p>
              )}
              <div>
                <label className="block text-xs font-medium text-fg-secondary mb-1.5">
                  {t('k8s.kubeconfigLabel')}
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    value={kubeconfigPath}
                    onChange={(e) => {
                      setKubeconfigPath(e.target.value);
                      invalidateTest();
                    }}
                    placeholder="~/.kube/config"
                    className="w-full bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-indigo-500/50 font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => handleBrowseK8sFile(setKubeconfigPath, t('k8s.kubeconfigDialogTitle'))}
                    title={t('k8s.browse')}
                    className="px-2.5 rounded-md bg-fill-subtle hover:bg-fill-hover border border-border-light text-fg-muted hover:text-fg transition-colors"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                  </button>
                </div>
                <p className="mt-1 text-[11px] text-fg-subtle">{t('k8s.kubeconfigHint')}</p>
              </div>
              <div>
                <label className="block text-xs font-medium text-fg-secondary mb-1.5">
                  {t('k8s.kubectlLabel')}
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    value={kubectlPath}
                    onChange={(e) => {
                      setKubectlPath(e.target.value);
                      invalidateTest();
                    }}
                    placeholder={t('k8s.kubectlPlaceholder')}
                    className="w-full bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-indigo-500/50 font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => handleBrowseK8sFile(setKubectlPath, t('k8s.kubectlDialogTitle'))}
                    title={t('k8s.browse')}
                    className="px-2.5 rounded-md bg-fill-subtle hover:bg-fill-hover border border-border-light text-fg-muted hover:text-fg transition-colors"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                  </button>
                </div>
                <p className="mt-1 text-[11px] text-fg-subtle">{t('k8s.kubectlHint')}</p>
              </div>
            </div>
            </>
          ) : type === 's3' ? (
            <>
              <fieldset disabled={isShared} className="space-y-4 min-w-0 disabled:opacity-60">
              <div>
                <label className="block text-xs font-medium text-fg-secondary mb-1.5">
                  {t('s3.endpointLabel')}
                </label>
                <input
                  type="text"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={endpoint}
                  onChange={(e) => setEndpoint(e.target.value)}
                  placeholder="https://<account_id>.r2.cloudflarestorage.com"
                  className="w-full bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-indigo-500/50 font-mono"
                />
                {endpoint.trim().startsWith('http://') &&
                  !endpoint.includes('localhost') &&
                  !endpoint.includes('127.0.0.1') &&
                  !endpoint.includes('::1') && (
                    <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">
                      {t('s3.plainHttpWarning')}
                    </p>
                  )}
              </div>

              <div className="flex items-start justify-between gap-3 rounded-md border border-border-subtle bg-surface-muted/50 px-3 py-2">
                <div className="flex-1">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-fg-secondary">
                    <Layers className="w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400" />
                    <span id="all-buckets-label">{t('s3.allBuckets')}</span>
                  </div>
                  <p className="text-[11px] text-fg-subtle mt-0.5">
                    <Trans t={t} i18nKey="s3.allBucketsHint" components={{ code: <code className="font-mono" /> }} />
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={allBuckets}
                  aria-labelledby="all-buckets-label"
                  onClick={() => {
                    setAllBuckets((v) => !v);
                    invalidateTest();
                  }}
                  className={`relative mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60 ${allBuckets ? 'bg-indigo-600' : 'bg-zinc-300 dark:bg-zinc-700'}`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${allBuckets ? 'translate-x-4' : 'translate-x-0.5'}`}
                  />
                </button>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-fg-secondary mb-1.5">
                    {t('s3.bucketLabel')}
                  </label>
                  <input
                    type="text"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    value={allBuckets ? '' : bucket}
                    onChange={(e) => setBucket(e.target.value)}
                    disabled={allBuckets}
                    placeholder={allBuckets ? t('s3.allBuckets') : 'my-bucket'}
                    className="w-full bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-indigo-500/50 font-mono disabled:opacity-50 disabled:cursor-not-allowed"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-fg-secondary mb-1.5">
                    {t('s3.regionLabel')}
                  </label>
                  <input
                    type="text"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    value={region}
                    onChange={(e) => setRegion(e.target.value)}
                    placeholder="auto / eu-west-3"
                    className="w-full bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-indigo-500/50 font-mono"
                  />
                </div>
              </div>
              </fieldset>

              <div>
                <label className="block text-xs font-medium text-fg-secondary mb-1.5">
                  Access Key ID
                </label>
                <input
                  type="text"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={accessKey}
                  onChange={(e) => setAccessKey(e.target.value)}
                  placeholder="AKIAIOSFODNN7EXAMPLE"
                  className="w-full bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-indigo-500/50 font-mono"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="text-xs font-medium text-fg-secondary">
                    Secret Access Key
                  </label>
                  <span className="text-[10px] text-fg-subtle flex items-center gap-1">
                    <Lock className="w-3 h-3 text-emerald-600 dark:text-emerald-400" /> {t('form.keychain')}
                  </span>
                </div>
                <input
                  type="password"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={secretKey}
                  onChange={(e) => setSecretKey(e.target.value)}
                  placeholder={canReuseMainSecret ? STORED_SECRET_PLACEHOLDER : '••••••••••••••••••••••••••••••'}
                  className="w-full bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-indigo-500/50 font-mono"
                />
              </div>

              {!allBuckets && (
                <div className="rounded-md border border-border-subtle bg-surface-muted/50 px-3 py-2 space-y-3">
                  <fieldset disabled={isShared} className="flex items-start justify-between gap-3 min-w-0 disabled:opacity-60">
                    <div className="flex-1">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-fg-secondary">
                        <Lock className="w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400" />
                        <span id="rclone-crypt-label">{t('s3.rcloneCrypt')}</span>
                      </div>
                      <p className="text-[11px] text-fg-subtle mt-0.5">{t('s3.rcloneCryptHint')}</p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={rcloneCrypt}
                      aria-labelledby="rclone-crypt-label"
                      onClick={() => {
                        setRcloneCrypt((v) => !v);
                        invalidateTest();
                      }}
                      className={`relative mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60 ${rcloneCrypt ? 'bg-indigo-600' : 'bg-zinc-300 dark:bg-zinc-700'}`}
                    >
                      <span
                        className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${rcloneCrypt ? 'translate-x-4' : 'translate-x-0.5'}`}
                      />
                    </button>
                  </fieldset>
                  {rcloneCrypt && (
                    <>
                    <div>
                      <label htmlFor="crypt-password" className="block text-xs font-medium text-fg-secondary mb-1.5">
                        {t('s3.cryptPasswordLabel')}
                      </label>
                      <input
                        id="crypt-password"
                        type="password"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        value={cryptPassword}
                        onChange={(e) => {
                          setCryptPassword(e.target.value);
                          invalidateTest();
                        }}
                        placeholder={keepsCryptSecret ? STORED_SECRET_PLACEHOLDER : ''}
                        className="w-full bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-indigo-500/50 font-mono"
                      />
                    </div>
                    <div>
                      <label htmlFor="crypt-salt" className="block text-xs font-medium text-fg-secondary mb-1.5">
                        {t('s3.cryptSaltLabel')}
                      </label>
                      <input
                        id="crypt-salt"
                        type="password"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        value={cryptSalt}
                        onChange={(e) => {
                          setCryptSalt(e.target.value);
                          invalidateTest();
                        }}
                        placeholder={keepsCryptSecret ? STORED_SECRET_PLACEHOLDER : t('s3.cryptSaltPlaceholder')}
                        className="w-full bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-indigo-500/50 font-mono"
                      />
                    </div>
                      <p className="text-[11px] text-fg-subtle">{t('s3.cryptPasswordHint')}</p>
                    </>
                  )}
                </div>
              )}
            </>
          ) : (
            <>
              {/* Host & Port */}
              <fieldset disabled={isShared} className="grid grid-cols-4 gap-3 min-w-0 disabled:opacity-60">
                <div className="col-span-3">
                  <label className="block text-xs font-medium text-fg-secondary mb-1.5">
                    {t('sftp.hostLabel')}
                  </label>
                  <input
                    type="text"
                    required
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    value={host}
                    onChange={(e) => {
                      setHost(e.target.value);
                      invalidateTest();
                    }}
                    placeholder={t('sftp.hostPlaceholder')}
                    className="w-full bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-sky-500/50 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-fg-secondary mb-1.5">
                    Port
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={65535}
                    placeholder="22"
                    value={port}
                    onChange={(e) => {
                      setPort(parsePortInput(e.target.value));
                      invalidateTest();
                    }}
                    onKeyDown={(e) => {
                      if (['e', 'E', '+', '-', '.'].includes(e.key)) {
                        e.preventDefault();
                      }
                    }}
                    className="w-full bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-sky-500/50 font-mono"
                  />
                </div>
              </fieldset>

              {/* Username */}
              <div>
                <label className="block text-xs font-medium text-fg-secondary mb-1.5">
                  {t('sftp.usernameLabel')}
                </label>
                <input
                  type="text"
                  required
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={username}
                  onChange={(e) => {
                    setUsername(e.target.value);
                    invalidateTest();
                  }}
                  placeholder="root / ubuntu / deploy"
                  className="w-full bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-sky-500/50 font-mono"
                />
              </div>

              {/* SFTP Authentication Type Switcher */}
              <div>
                <label className="block text-xs font-medium text-fg-secondary mb-1.5">
                  {t('sftp.authLabel')}
                </label>
                <div className="grid grid-cols-3 gap-2 p-1 bg-surface-muted/80 rounded-lg border border-border-subtle">
                  <button
                    type="button"
                    onClick={() => {
                      setAuthType('key');
                      invalidateTest();
                    }}
                    className={`flex items-center justify-center gap-1.5 py-1.5 rounded-md text-xs font-medium transition-all ${authType === 'key'
                        ? 'bg-sky-500/15 dark:bg-sky-500/20 text-sky-700 dark:text-sky-300 border border-sky-500/35 dark:border-sky-500/30'
                        : 'text-fg-muted hover:text-fg'
                      }`}
                  >
                    <Key className="w-3.5 h-3.5" />
                    <span>{t('sftp.authKey')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAuthType('password');
                      invalidateTest();
                    }}
                    className={`flex items-center justify-center gap-1.5 py-1.5 rounded-md text-xs font-medium transition-all ${authType === 'password'
                        ? 'bg-sky-500/15 dark:bg-sky-500/20 text-sky-700 dark:text-sky-300 border border-sky-500/35 dark:border-sky-500/30'
                        : 'text-fg-muted hover:text-fg'
                      }`}
                  >
                    <Lock className="w-3.5 h-3.5" />
                    <span>{t('sftp.authPassword')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAuthType('agent');
                      invalidateTest();
                    }}
                    className={`flex items-center justify-center gap-1.5 py-1.5 rounded-md text-xs font-medium transition-all ${authType === 'agent'
                        ? 'bg-sky-500/15 dark:bg-sky-500/20 text-sky-700 dark:text-sky-300 border border-sky-500/35 dark:border-sky-500/30'
                        : 'text-fg-muted hover:text-fg'
                      }`}
                    title="ssh-agent, 1Password, Secretive…"
                  >
                    <Fingerprint className="w-3.5 h-3.5" />
                    <span>{t('sftp.authAgent')}</span>
                  </button>
                </div>
              </div>

              {authType === 'agent' ? (
                <>
                  <p className="text-[11px] text-fg-muted leading-relaxed">
                    <Trans t={t} i18nKey="sftp.agentIntro" components={{ mono: <span className="font-mono" /> }} />
                  </p>

                  {/* Optional public key restricting the agent identity */}
                  <div>
                    <label className="block text-xs font-medium text-fg-secondary mb-1.5">
                      {t('sftp.agentKeyLabel')}
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        value={agentKeyPath}
                        onChange={(e) => {
                          setAgentKeyPath(e.target.value);
                          invalidateTest();
                        }}
                        placeholder={t('sftp.agentKeyPlaceholder')}
                        className="flex-1 bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-sky-500/50 font-mono"
                      />
                      <button
                        type="button"
                        onClick={handleBrowseAgentKey}
                        className="px-3 py-1.5 rounded-md bg-fill-subtle hover:bg-fill-hover text-xs font-medium text-fg-secondary border border-border-subtle transition-colors flex items-center gap-1.5 flex-shrink-0"
                        title={t('form.browseTitle')}
                      >
                        <FolderOpen className="w-3.5 h-3.5 text-sky-500 dark:text-sky-400" />
                        <span>{t('form.browse')}</span>
                      </button>
                    </div>
                    <p className="mt-1 text-[10px] text-fg-subtle">
                      {t('sftp.agentKeyHint')}
                    </p>
                  </div>

                  {/* Optional agent socket override */}
                  <div>
                    <label className="block text-xs font-medium text-fg-secondary mb-1.5">
                      {t('sftp.agentSocketLabel')}
                    </label>
                    <input
                      type="text"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      value={agentSocket}
                      onChange={(e) => {
                        setAgentSocket(e.target.value);
                        invalidateTest();
                      }}
                      placeholder={t('sftp.agentSocketPlaceholder')}
                      className="w-full bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-sky-500/50 font-mono"
                    />
                  </div>
                </>
              ) : authType === 'key' ? (
                <>
                  {/* SSH Key File Picker */}
                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label className="text-xs font-medium text-fg-secondary">
                        {t('sftp.keyFileLabel')}
                      </label>
                      <div className="flex items-center gap-1 text-[10px] text-fg-subtle">
                        <span>{t('sftp.keyPresets')}</span>
                        <button
                          type="button"
                          onClick={() => {
                            setKeyPath('~/.ssh/id_ed25519');
                            invalidateTest();
                          }}
                          className="hover:text-sky-600 dark:hover:text-sky-400 underline font-mono"
                        >
                          id_ed25519
                        </button>
                        <span>•</span>
                        <button
                          type="button"
                          onClick={() => {
                            setKeyPath('~/.ssh/id_rsa');
                            invalidateTest();
                          }}
                          className="hover:text-sky-600 dark:hover:text-sky-400 underline font-mono"
                        >
                          id_rsa
                        </button>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        required
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        value={keyPath}
                        onChange={(e) => {
                          setKeyPath(e.target.value);
                          invalidateTest();
                        }}
                        placeholder={t('sftp.keyPathPlaceholder')}
                        className="flex-1 bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-sky-500/50 font-mono"
                      />
                      <button
                        type="button"
                        onClick={handleBrowseKey}
                        className="px-3 py-1.5 rounded-md bg-fill-subtle hover:bg-fill-hover text-xs font-medium text-fg-secondary border border-border-subtle transition-colors flex items-center gap-1.5 flex-shrink-0"
                        title={t('form.browseTitle')}
                      >
                        <FolderOpen className="w-3.5 h-3.5 text-sky-500 dark:text-sky-400" />
                        <span>{t('form.browse')}</span>
                      </button>
                    </div>
                  </div>

                  {/* Key Passphrase */}
                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label className="text-xs font-medium text-fg-secondary">
                        {t('sftp.passphraseLabel')}
                      </label>
                      <span className="text-[10px] text-fg-subtle flex items-center gap-1">
                        <Lock className="w-3 h-3 text-emerald-600 dark:text-emerald-400" /> {t('form.keychain')}
                      </span>
                    </div>
                    <input
                      type="password"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      value={passphrase}
                      onChange={(e) => {
                        setPassphrase(e.target.value);
                        invalidateTest();
                      }}
                      placeholder={canReuseMainSecret ? STORED_SECRET_PLACEHOLDER : t('sftp.passphrasePlaceholder')}
                      className="w-full bg-surface-muted border border-border-light rounded-md px-3 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-sky-500/50 font-mono"
                    />
                  </div>
                </>
              ) : (
                /* Password Auth */
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="text-xs font-medium text-fg-secondary">
                      {t('sftp.passwordLabel')}
                    </label>
                    <span className="text-[10px] text-fg-subtle flex items-center gap-1">
                      <Lock className="w-3 h-3 text-emerald-600 dark:text-emerald-400" /> {t('form.keychain')}
                    </span>
                  </div>
                  <div className="relative flex items-center">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      required={!canReuseMainSecret}
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      value={password}
                      onChange={(e) => {
                        setPassword(e.target.value);
                        invalidateTest();
                      }}
                      placeholder={canReuseMainSecret ? STORED_SECRET_PLACEHOLDER : '••••••••••••••••••••••••••••••'}
                      className="w-full bg-surface-muted border border-border-light rounded-md pl-3 pr-9 py-1.5 text-xs text-fg placeholder-fg-subtle focus:outline-none focus:border-sky-500/50 font-mono"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="absolute right-2.5 text-fg-muted hover:text-fg transition-colors"
                      title={showPassword ? t('form.hideSecret') : t('form.showSecret')}
                    >
                      {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                </div>
              )}

              {/* Sudo / Root privileges toggle */}
              <div className="pt-2 border-t border-border-subtle">
                <label className="flex items-start gap-2.5 cursor-pointer group">
                  <input
                    type="checkbox"
                    checked={useSudo}
                    onChange={(e) => {
                      setUseSudo(e.target.checked);
                      invalidateTest();
                    }}
                    className="w-4 h-4 mt-0.5 rounded border-border-light bg-surface-muted text-indigo-600 focus:ring-0 focus:ring-offset-0 cursor-pointer"
                  />
                  <div className="flex-1">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-fg-secondary group-hover:text-fg transition-colors">
                      <ShieldAlert className="w-3.5 h-3.5 text-amber-500 dark:text-amber-400" />
                      <span>{t('sftp.sudoLabel')}</span>
                    </div>
                    <p className="text-[11px] text-fg-subtle mt-0.5">
                      {t('sftp.sudoHint')}
                    </p>
                  </div>
                </label>
              </div>

              {/* Network, Bastion & Proxy Accordion */}
              <div className="pt-2 border-t border-border-subtle space-y-3">
                <button
                  type="button"
                  onClick={() => setShowNetworkSettings(!showNetworkSettings)}
                  className="w-full flex items-center justify-between text-xs font-medium text-fg-secondary hover:text-fg transition-colors py-1 group"
                >
                  <div className="flex items-center gap-2">
                    <Globe className="w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400" />
                    <span>{t('network.toggle')}</span>
                    {(bastionEnabled || proxyEnabled) && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/15 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 border border-indigo-500/30 font-mono">
                        {[bastionEnabled && 'Bastion', proxyEnabled && `Proxy ${proxyType.toUpperCase()}`].filter(Boolean).join(' + ')}
                      </span>
                    )}
                  </div>
                  {showNetworkSettings ? <ChevronUp className="w-3.5 h-3.5 text-fg-muted group-hover:text-fg" /> : <ChevronDown className="w-3.5 h-3.5 text-fg-muted group-hover:text-fg" />}
                </button>

                {showNetworkSettings && (
                  <fieldset disabled={isShared} className="min-w-0 disabled:opacity-60">
                  <div className="space-y-4 p-3 bg-surface-muted/40 rounded-lg border border-border-subtle text-xs animate-in fade-in duration-150">
                    {/* --- Bastion Section --- */}
                    <div className="space-y-3">
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={bastionEnabled}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setBastionEnabled(checked);
                            if (checked && !bastionProfileId && otherSftpProfiles.length > 0) {
                              setBastionProfileId(otherSftpProfiles[0].id);
                            }
                            invalidateTest();
                          }}
                          className="w-4 h-4 rounded border-border-light bg-surface-muted text-sky-600 focus:ring-0 focus:ring-offset-0 cursor-pointer"
                        />
                        <span className="font-semibold text-fg flex items-center gap-1.5">
                          <Network className="w-3.5 h-3.5 text-sky-500 dark:text-sky-400" />
                          {t('bastion.enable')}
                        </span>
                      </label>

                      {bastionEnabled && (
                        <div className="pl-6 space-y-3 border-l-2 border-sky-500/30 pt-1">
                          {otherSftpProfiles.length > 0 && (
                            <div className="flex items-center gap-4 text-[11px] mb-2">
                              <label className="flex items-center gap-1.5 cursor-pointer text-fg-secondary">
                                <input
                                  type="radio"
                                  name="bastionMode"
                                  checked={bastionMode === 'profile'}
                                  onChange={() => {
                                    setBastionMode('profile');
                                    if (!bastionProfileId && otherSftpProfiles[0]) {
                                      setBastionProfileId(otherSftpProfiles[0].id);
                                    }
                                    invalidateTest();
                                  }}
                                  className="text-sky-500 focus:ring-0 cursor-pointer"
                                />
                                <span>{t('bastion.modeProfile')}</span>
                              </label>
                              <label className="flex items-center gap-1.5 cursor-pointer text-fg-secondary">
                                <input
                                  type="radio"
                                  name="bastionMode"
                                  checked={bastionMode === 'custom'}
                                  onChange={() => {
                                    setBastionMode('custom');
                                    invalidateTest();
                                  }}
                                  className="text-sky-500 focus:ring-0 cursor-pointer"
                                />
                                <span>{t('bastion.modeCustom')}</span>
                              </label>
                            </div>
                          )}

                          {bastionMode === 'profile' && otherSftpProfiles.length > 0 ? (
                            <div>
                              <label className="block text-[11px] font-medium text-fg-muted mb-1">
                                {t('bastion.selectLabel')}
                              </label>
                              <select
                                value={bastionProfileId || otherSftpProfiles[0]?.id || ''}
                                onChange={(e) => {
                                  setBastionProfileId(e.target.value);
                                  invalidateTest();
                                }}
                                className="w-full bg-surface-muted border border-border-light rounded-md px-2.5 py-1.5 text-xs text-fg focus:outline-none focus:border-sky-500/50"
                              >
                                {bastionProfileUnavailable && (
                                  <option value={bastionProfileId} disabled>
                                    {t('bastion.unavailableOption')}
                                  </option>
                                )}
                                {otherSftpProfiles.map((p) => (
                                  <option key={p.id} value={p.id}>
                                    {p.name} ({p.username}@{p.host}:{p.port || 22})
                                  </option>
                                ))}
                              </select>
                            </div>
                          ) : (
                            <div className="space-y-3">
                              <div className="grid grid-cols-4 gap-2">
                                <div className="col-span-3">
                                  <label className="block text-[11px] font-medium text-fg-muted mb-1">
                                    {t('bastion.hostLabel')}
                                  </label>
                                  <input
                                    type="text"
                                    value={bastionHost}
                                    onChange={(e) => {
                                      setBastionHost(e.target.value);
                                      invalidateTest();
                                    }}
                                    placeholder={t('bastion.hostPlaceholder')}
                                    className="w-full bg-surface-muted border border-border-light rounded-md px-2.5 py-1 text-xs text-fg font-mono placeholder-fg-subtle focus:outline-none focus:border-sky-500/50"
                                  />
                                </div>
                                <div>
                                  <label className="block text-[11px] font-medium text-fg-muted mb-1">
                                    Port
                                  </label>
                                  <input
                                    type="number"
                                    min={0}
                                    max={65535}
                                    placeholder="22"
                                    value={bastionPort}
                                    onChange={(e) => {
                                      setBastionPort(parsePortInput(e.target.value));
                                      invalidateTest();
                                    }}
                                    onKeyDown={(e) => {
                                      if (['e', 'E', '+', '-', '.'].includes(e.key)) {
                                        e.preventDefault();
                                      }
                                    }}
                                    className="w-full bg-surface-muted border border-border-light rounded-md px-2.5 py-1 text-xs text-fg placeholder-fg-subtle font-mono focus:outline-none focus:border-sky-500/50"
                                  />
                                </div>
                              </div>

                              <div>
                                <label className="block text-[11px] font-medium text-fg-muted mb-1">
                                  {t('bastion.usernameLabel')}
                                </label>
                                <input
                                  type="text"
                                  value={bastionUsername}
                                  onChange={(e) => {
                                    setBastionUsername(e.target.value);
                                    invalidateTest();
                                  }}
                                  placeholder="bastion-user"
                                  className="w-full bg-surface-muted border border-border-light rounded-md px-2.5 py-1 text-xs text-fg font-mono placeholder-fg-subtle focus:outline-none focus:border-sky-500/50"
                                />
                              </div>

                              <div>
                                <div className="grid grid-cols-3 gap-1.5 p-0.5 bg-surface-inset rounded-md border border-border-subtle mb-2">
                                  <button
                                    type="button"
                                    onClick={() => setBastionAuthType('key')}
                                    className={`py-1 rounded text-[11px] font-medium ${bastionAuthType === 'key' ? 'bg-sky-500/15 dark:bg-sky-500/20 text-sky-700 dark:text-sky-300 border border-sky-500/35 dark:border-sky-500/30' : 'text-fg-muted hover:text-fg'}`}
                                  >
                                    {t('bastion.authKey')}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setBastionAuthType('password')}
                                    className={`py-1 rounded text-[11px] font-medium ${bastionAuthType === 'password' ? 'bg-sky-500/15 dark:bg-sky-500/20 text-sky-700 dark:text-sky-300 border border-sky-500/35 dark:border-sky-500/30' : 'text-fg-muted hover:text-fg'}`}
                                  >
                                    {t('sftp.authPassword')}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setBastionAuthType('agent')}
                                    className={`py-1 rounded text-[11px] font-medium ${bastionAuthType === 'agent' ? 'bg-sky-500/15 dark:bg-sky-500/20 text-sky-700 dark:text-sky-300 border border-sky-500/35 dark:border-sky-500/30' : 'text-fg-muted hover:text-fg'}`}
                                  >
                                    {t('sftp.authAgent')}
                                  </button>
                                </div>

                                {bastionAuthType === 'agent' ? (
                                  <div className="space-y-2">
                                    <input
                                      type="text"
                                      value={bastionAgentKeyPath}
                                      onChange={(e) => setBastionAgentKeyPath(e.target.value)}
                                      placeholder={t('bastion.agentKeyPlaceholder')}
                                      className="w-full bg-surface-muted border border-border-light rounded-md px-2.5 py-1 text-xs text-fg font-mono placeholder-fg-subtle focus:outline-none focus:border-sky-500/50"
                                    />
                                    <input
                                      type="text"
                                      value={bastionAgentSocket}
                                      onChange={(e) => setBastionAgentSocket(e.target.value)}
                                      placeholder={t('bastion.agentSocketPlaceholder')}
                                      className="w-full bg-surface-muted border border-border-light rounded-md px-2.5 py-1 text-xs text-fg font-mono placeholder-fg-subtle focus:outline-none focus:border-sky-500/50"
                                    />
                                  </div>
                                ) : bastionAuthType === 'key' ? (
                                  <div className="space-y-2">
                                    <div className="flex gap-1.5">
                                      <input
                                        type="text"
                                        value={bastionKeyPath}
                                        onChange={(e) => setBastionKeyPath(e.target.value)}
                                        placeholder="~/.ssh/id_ed25519"
                                        className="flex-1 bg-surface-muted border border-border-light rounded-md px-2.5 py-1 text-xs text-fg font-mono placeholder-fg-subtle focus:outline-none focus:border-sky-500/50"
                                      />
                                      <button
                                        type="button"
                                        onClick={handleBrowseBastionKey}
                                        className="px-2 py-1 rounded bg-fill-subtle hover:bg-fill-hover text-[11px] text-fg-secondary border border-border-subtle"
                                      >
                                        {t('form.browse')}
                                      </button>
                                    </div>
                                    {!isShared && <input
                                      type="password"
                                      value={bastionPassphrase}
                                      onChange={(e) => setBastionPassphrase(e.target.value)}
                                      placeholder={canReuseBastionSecret ? STORED_SECRET_PLACEHOLDER : t('bastion.passphrasePlaceholder')}
                                      className="w-full bg-surface-muted border border-border-light rounded-md px-2.5 py-1 text-xs text-fg font-mono placeholder-fg-subtle focus:outline-none focus:border-sky-500/50"
                                    />}
                                  </div>
                                ) : isShared ? null : (
                                  <div className="relative flex items-center">
                                    <input
                                      type={showBastionPassword ? 'text' : 'password'}
                                      value={bastionPassword}
                                      onChange={(e) => setBastionPassword(e.target.value)}
                                      placeholder={canReuseBastionSecret ? STORED_SECRET_PLACEHOLDER : t('bastion.passwordLabel')}
                                      className="w-full bg-surface-muted border border-border-light rounded-md pl-2.5 pr-8 py-1 text-xs text-fg font-mono placeholder-fg-subtle focus:outline-none focus:border-sky-500/50"
                                    />
                                    <button
                                      type="button"
                                      onClick={() => setShowBastionPassword(!showBastionPassword)}
                                      className="absolute right-2 text-fg-muted hover:text-fg"
                                    >
                                      {showBastionPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                                    </button>
                                  </div>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    {/* --- Proxy Section --- */}
                    <div className="space-y-3 pt-3 border-t border-border-subtle">
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={proxyEnabled}
                          onChange={(e) => {
                            setProxyEnabled(e.target.checked);
                            invalidateTest();
                          }}
                          className="w-4 h-4 rounded border-border-light bg-surface-muted text-emerald-600 focus:ring-0 focus:ring-offset-0 cursor-pointer"
                        />
                        <span className="font-semibold text-fg flex items-center gap-1.5">
                          <Globe className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                          {t('proxy.enable')}
                        </span>
                      </label>

                      {proxyEnabled && (
                        <div className="pl-6 space-y-3 border-l-2 border-emerald-500/30 pt-1">
                          <div className="grid grid-cols-2 gap-1.5 p-0.5 bg-surface-inset rounded-md border border-border-subtle">
                            <button
                              type="button"
                              onClick={() => {
                                setProxyType('socks5');
                                if (resolvePort(proxyPort, 8080) === 8080) setProxyPort(1080);
                                invalidateTest();
                              }}
                              className={`py-1 rounded text-[11px] font-medium ${proxyType === 'socks5' ? 'bg-emerald-500/15 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 border border-emerald-500/35 dark:border-emerald-500/30' : 'text-fg-muted hover:text-fg'}`}
                            >
                              SOCKS5
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setProxyType('http');
                                if (resolvePort(proxyPort, 1080) === 1080) setProxyPort(8080);
                                invalidateTest();
                              }}
                              className={`py-1 rounded text-[11px] font-medium ${proxyType === 'http' ? 'bg-emerald-500/15 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 border border-emerald-500/35 dark:border-emerald-500/30' : 'text-fg-muted hover:text-fg'}`}
                            >
                              HTTP CONNECT
                            </button>
                          </div>

                          {proxyType === 'http' && (
                            <div className="flex items-start gap-1.5 p-2 rounded-md bg-amber-500/10 border border-amber-500/20 text-[11px] text-amber-800 dark:text-amber-300">
                              <ShieldAlert className="w-3.5 h-3.5 flex-shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                              <span>
                                {t('proxy.httpWarning')}
                              </span>
                            </div>
                          )}

                          <div className="grid grid-cols-4 gap-2">
                            <div className="col-span-3">
                              <label className="block text-[11px] font-medium text-fg-muted mb-1">
                                {t('proxy.hostLabel')}
                              </label>
                              <input
                                type="text"
                                value={proxyHost}
                                onChange={(e) => {
                                  setProxyHost(e.target.value);
                                  invalidateTest();
                                }}
                                placeholder={t('proxy.hostPlaceholder')}
                                className="w-full bg-surface-muted border border-border-light rounded-md px-2.5 py-1 text-xs text-fg font-mono placeholder-fg-subtle focus:outline-none focus:border-emerald-500/50"
                              />
                            </div>
                            <div>
                              <label className="block text-[11px] font-medium text-fg-muted mb-1">
                                Port
                              </label>
                              <input
                                type="number"
                                min={0}
                                max={65535}
                                placeholder={proxyType === 'http' ? '8080' : '1080'}
                                value={proxyPort}
                                onChange={(e) => {
                                  setProxyPort(parsePortInput(e.target.value));
                                  invalidateTest();
                                }}
                                onKeyDown={(e) => {
                                  if (['e', 'E', '+', '-', '.'].includes(e.key)) {
                                    e.preventDefault();
                                  }
                                }}
                                className="w-full bg-surface-muted border border-border-light rounded-md px-2.5 py-1 text-xs text-fg placeholder-fg-subtle font-mono focus:outline-none focus:border-emerald-500/50"
                              />
                            </div>
                          </div>

                          <div className="grid grid-cols-2 gap-2">
                            <div>
                              <label className="block text-[11px] font-medium text-fg-muted mb-1">
                                {t('proxy.usernameLabel')}
                              </label>
                              <input
                                type="text"
                                value={proxyUsername}
                                onChange={(e) => {
                                  setProxyUsername(e.target.value);
                                  invalidateTest();
                                }}
                                placeholder="proxy-user"
                                className="w-full bg-surface-muted border border-border-light rounded-md px-2.5 py-1 text-xs text-fg font-mono placeholder-fg-subtle focus:outline-none focus:border-emerald-500/50"
                              />
                            </div>
                            {!isShared && <div>
                              <label className="block text-[11px] font-medium text-fg-muted mb-1">
                                {t('proxy.passwordOptionalLabel')}
                              </label>
                              <div className="relative flex items-center">
                                <input
                                  type={showProxyPassword ? 'text' : 'password'}
                                  value={proxyPassword}
                                  onChange={(e) => {
                                    setProxyPassword(e.target.value);
                                    invalidateTest();
                                  }}
                                  placeholder={canReuseProxySecret ? STORED_SECRET_PLACEHOLDER : '••••••••'}
                                  className="w-full bg-surface-muted border border-border-light rounded-md pl-2.5 pr-8 py-1 text-xs text-fg font-mono placeholder-fg-subtle focus:outline-none focus:border-emerald-500/50"
                                />
                                <button
                                  type="button"
                                  onClick={() => setShowProxyPassword(!showProxyPassword)}
                                  className="absolute right-2 text-fg-muted hover:text-fg"
                                >
                                  {showProxyPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                                </button>
                              </div>
                            </div>}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                  </fieldset>
                )}

                {/* Shared profile: network settings are locked, but their secrets are personal
                    and stored in the local keyring, so they stay editable here. */}
                {isShared && ((bastionEnabled && effectiveBastionMode === 'custom' && bastionAuthType !== 'agent') ||
                  (proxyEnabled && proxyUsername.trim() !== '')) && (
                  <div className="space-y-2 p-3 bg-surface-muted/40 rounded-lg border border-border-subtle text-xs">
                    <div className="text-[11px] font-medium text-fg-secondary flex items-center gap-1.5">
                      <Lock className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                      {t('network.sharedSecretsTitle')}
                    </div>
                    {bastionEnabled && effectiveBastionMode === 'custom' && bastionAuthType !== 'agent' && (
                      <input
                        type="password"
                        aria-label={bastionAuthType === 'key' ? t('bastion.passphraseLabel') : t('bastion.passwordLabel')}
                        value={bastionAuthType === 'key' ? bastionPassphrase : bastionPassword}
                        onChange={(e) =>
                          bastionAuthType === 'key' ? setBastionPassphrase(e.target.value) : setBastionPassword(e.target.value)
                        }
                        placeholder={
                          canReuseBastionSecret
                            ? STORED_SECRET_PLACEHOLDER
                            : bastionAuthType === 'key'
                              ? t('bastion.passphrasePlaceholder')
                              : t('bastion.passwordLabel')
                        }
                        className="w-full bg-surface-muted border border-border-light rounded-md px-2.5 py-1 text-xs text-fg font-mono placeholder-fg-subtle focus:outline-none focus:border-sky-500/50"
                      />
                    )}
                    {proxyEnabled && proxyUsername.trim() !== '' && (
                      <input
                        type="password"
                        aria-label={t('proxy.passwordLabel')}
                        value={proxyPassword}
                        onChange={(e) => {
                          setProxyPassword(e.target.value);
                          invalidateTest();
                        }}
                        placeholder={canReuseProxySecret ? STORED_SECRET_PLACEHOLDER : t('proxy.passwordLabel')}
                        className="w-full bg-surface-muted border border-border-light rounded-md px-2.5 py-1 text-xs text-fg font-mono placeholder-fg-subtle focus:outline-none focus:border-emerald-500/50"
                      />
                    )}
                  </div>
                )}
              </div>
            </>
          )}

          {/* Test connection result & expandable log console */}
          {testResult && (
            <div className="space-y-2 animate-in fade-in">
              {/* Summary Banner */}
              <div
                className={`p-3 rounded-lg border text-xs flex items-start justify-between gap-2.5 ${testResult.type === 'success'
                    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                    : 'bg-red-500/10 border-red-500/30 text-red-700 dark:text-red-300'
                  }`}
              >
                <div className="flex items-start gap-2.5 flex-1 min-w-0">
                  {testResult.type === 'success' ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 flex-shrink-0 mt-0.5" />
                  ) : (
                    <AlertCircle className="w-4 h-4 text-red-500 dark:text-red-400 flex-shrink-0 mt-0.5" />
                  )}
                  <div className="flex-1 min-w-0">
                    <div className="font-semibold mb-0.5">
                      {testResult.type === 'success' ? t('result.success') : t('result.failure')}
                    </div>
                    <p className="text-[11px] leading-relaxed opacity-90 break-words">
                      {testResult.message}
                    </p>
                  </div>
                </div>

                {/* Toggle Logs Button */}
                {testResult.logs && testResult.logs.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowLogs(!showLogs)}
                    className="flex items-center gap-1 text-[11px] px-2 py-1 rounded bg-fill-subtle hover:bg-fill-hover text-fg-secondary transition-colors flex-shrink-0 font-medium"
                  >
                    <Terminal className="w-3 h-3 text-sky-500 dark:text-sky-400" />
                    <span>{showLogs ? t('result.hideLogs') : t('result.showLogs')}</span>
                    {showLogs ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                  </button>
                )}
              </div>

              {/* Expandable Technical Log Box */}
              {showLogs && testResult.logs && (
                <div className="p-3 bg-surface-inset border border-border-subtle rounded-lg space-y-2">
                  <div className="flex items-center justify-between pb-1.5 border-b border-border-subtle text-[11px] text-fg-muted font-mono">
                    <span className="flex items-center gap-1.5 text-fg-secondary font-semibold">
                      <Terminal className="w-3.5 h-3.5 text-sky-500 dark:text-sky-400" />
                      {t('result.logTitle')}
                    </span>
                    <button
                      type="button"
                      onClick={handleCopyLogs}
                      className="flex items-center gap-1 text-[10px] text-fg-muted hover:text-fg px-2 py-0.5 rounded bg-fill-subtle hover:bg-fill-hover transition-colors"
                      title={t('result.copyLogsTitle')}
                    >
                      {copiedLogs ? <Check className="w-3 h-3 text-emerald-500 dark:text-emerald-400" /> : <Copy className="w-3 h-3" />}
                      <span>{copiedLogs ? t('result.copied') : t('result.copyLogs')}</span>
                    </button>
                  </div>

                  <div className="max-h-44 overflow-y-auto space-y-1 font-mono text-[11px] text-fg-secondary select-text leading-relaxed">
                    {testResult.logs.map((line, idx) => (
                      <div
                        key={idx}
                        className={`truncate ${LOG_LEVEL_CLASSES[line.level]}`}
                      >
                        {formatLogLine(line)}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Action buttons */}
          <div className="pt-3 flex items-center justify-between border-t border-border-subtle flex-shrink-0">
            <button
              type="button"
              disabled={isTesting}
              onClick={handleTestConnection}
              className="px-3 py-1.5 rounded-md text-xs font-medium bg-fill-subtle hover:bg-fill-hover text-fg-secondary hover:text-fg border border-border-subtle transition-colors flex items-center justify-center gap-1.5 min-w-[155px] disabled:opacity-50"
            >
              {isTesting ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-500 dark:text-sky-400" />
                  <span>{t('actions.testing')}</span>
                </>
              ) : (
                <>
                  <Activity className="w-3.5 h-3.5 text-sky-500 dark:text-sky-400" />
                  <span>{t('actions.test')}</span>
                </>
              )}
            </button>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleClose}
                className="px-3 py-1.5 rounded-md text-xs font-medium text-fg-muted hover:text-fg hover:bg-fill-subtle transition-colors"
              >
                {t('actions.cancel', { ns: 'common' })}
              </button>
              <button
                type="submit"
                className="px-4 py-1.5 rounded-md text-xs font-medium bg-indigo-600 hover:bg-indigo-500 text-white shadow-md transition-all flex items-center gap-1.5"
              >
                <Check className="w-3.5 h-3.5" />
                <span>{editingProfile ? t('actions.update') : t('actions.saveAndConnect')}</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
