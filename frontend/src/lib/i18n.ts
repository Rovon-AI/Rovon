"use client";

import { useCallback, useSyncExternalStore } from "react";

export type Locale = "ja" | "en";

export const DEFAULT_LOCALE: Locale = "ja";

export const SUPPORTED_LOCALES: ReadonlyArray<{ code: Locale; label: string }> = [
  { code: "ja", label: "日本語" },
  { code: "en", label: "English" },
];

const LOCALE_STORAGE_KEY = "ticklab.locale.v1";

export interface AppMessages {
  auth: {
    subtitle: string;
    languageLabel: string;
    loginTitle: string;
    loginDescription: string;
    registerTitle: string;
    registerDescription: string;
    usernameLabel: string;
    usernameRegisterLabel: string;
    usernamePlaceholder: string;
    usernameRegisterPlaceholder: string;
    usernameHint: string;
    displayNameLabel: string;
    displayNamePlaceholder: string;
    passwordLabel: string;
    passwordRegisterLabel: string;
    passwordHint: string;
    passwordPlaceholder: string;
    passwordRegisterPlaceholder: string;
    confirmPasswordLabel: string;
    confirmPasswordPlaceholder: string;
    showPasswordAria: string;
    hidePasswordAria: string;
    showConfirmPasswordAria: string;
    hideConfirmPasswordAria: string;
    ruleLength: string;
    ruleAlphanumeric: string;
    ruleMatch: string;
    loginSubmit: string;
    loginSubmitting: string;
    registerSubmit: string;
    registerSubmitting: string;
    noAccountPrompt: string;
    goToRegisterLink: string;
    hasAccountPrompt: string;
    goToLoginLink: string;
    registrationDisabled: string;
    devModeTitle: string;
    devModeBadge: string;
    devModeDescription: string;
    devModeButton: string;
    devModeLoggingIn: string;
    retryConnection: string;
    loginFailedFallback: string;
    registerFailedFallback: string;
    devLoginFailedFallback: string;
  };
  validation: {
    usernameRequired: string;
    usernameForbiddenChars: string;
    usernameInvalidLength: string;
    passwordRequired: string;
    passwordForbiddenChars: string;
    passwordInvalidLength: string;
    passwordMismatch: string;
  };
  account: {
    menuTitle: string;
    devModeBadge: string;
    languageLabel: string;
    logout: string;
    loggingOut: string;
    logoutFailed: string;
    logoutFailedFallback: string;
  };
  status: {
    checkingAuth: string;
    sessionExpired: string;
    authCheckTimeout: string;
    connectionFailed: string;
    accountDeleted: string;
  };
  apiErrors: {
    invalidCredentials: string;
    usernameTaken: string;
    reservedUsername: string;
    registrationDisabled: string;
    devModeDisabled: string;
    devAccountUnavailable: string;
    rateLimited: string;
    crossSiteBlocked: string;
    originNotAllowed: string;
    authRequired: string;
    passwordFormatInvalid: string;
    usernameFormatInvalid: string;
    displayNameTooLong: string;
    displayNameControlChars: string;
    currentPasswordIncorrect: string;
    devAccountDeleteForbidden: string;
    ownedSharedTeamsBlocking: string;
  };
  team: {
    personalTag: string;
    defaultTag: string;
    readOnlyBadge: string;
    manageButton: string;
    modalTitle: string;
    modalDescription: string;
    tabMembers: string;
    tabDatasets: string;
    tabSettings: string;
    createTeamTitle: string;
    createTeamPlaceholder: string;
    createTeamButton: string;
    creatingTeam: string;
    renameTeamTitle: string;
    renameTeamButton: string;
    deleteTeamTitle: string;
    deleteTeamDescription: string;
    deleteTeamButton: string;
    deleteTeamConfirmTitle: string;
    deleteTeamConfirmBody: string;
    personalReadonlyNotice: string;
    addMemberTitle: string;
    usernamePlaceholder: string;
    addMemberButton: string;
    addingMember: string;
    customPermissionsLabel: string;
    savePermissions: string;
    cancelEdit: string;
    editMember: string;
    removeMember: string;
    leaveTeam: string;
    leaveTeamConfirmTitle: string;
    leaveTeamConfirmBody: string;
    transferOwnership: string;
    transferConfirmTitle: string;
    transferConfirmBody: string;
    noDatasets: string;
    moveDatasetLabel: string;
    moveButton: string;
    deleteDatasetButton: string;
    deleteDatasetConfirmTitle: string;
    deleteDatasetConfirmBody: string;
    roleOwner: string;
    roleAdmin: string;
    roleEditor: string;
    roleViewer: string;
    roleCustom: string;
    permEdit: string;
    permImport: string;
    permExport: string;
    permDeleteDataset: string;
    permMoveDataset: string;
    permManageMembers: string;
    cancel: string;
    confirm: string;
  };
  nav: {
    home: string;
    datasets: string;
    team: string;
    ingest: string;
    settings: string;
    workspaceLabel: string;
    noTeams: string;
    manageTeamLink: string;
    showTutorial: string;
  };
  home: {
    title: string;
    subtitle: string;
    searchPlaceholder: string;
    importButton: string;
    rescanButton: string;
    rescanningButton: string;
    colName: string;
    colRobot: string;
    colEpisodes: string;
    colFrames: string;
    colFps: string;
    colCameras: string;
    colUpdated: string;
    colActions: string;
    openStudio: string;
    emptyTitle: string;
    emptyDescription: string;
    noMatchTitle: string;
    noMatchDescription: string;
    deletedTag: string;
    datasetCount: string;
  };
  studio: {
    backToDatasets: string;
    datasetNotFoundTitle: string;
    datasetNotFoundDescription: string;
    returnHome: string;
    loadingDataset: string;
  };
  settingsPage: {
    title: string;
    subtitle: string;
    sectionGeneral: string;
    sectionAccount: string;
    sectionTokens: string;
    generalTitle: string;
    generalDescription: string;
    autoPlayLabel: string;
    autoPlayDescription: string;
    showDeletedLabel: string;
    showDeletedDescription: string;
    confirmDeleteLabel: string;
    confirmDeleteDescription: string;
    playbackRateLabel: string;
    playbackRateDescription: string;
    languageLabel: string;
    languageDescription: string;
    accountTitle: string;
    accountDescription: string;
    usernameField: string;
    displayNameField: string;
    authModeField: string;
    sessionExpiresField: string;
    passwordChangeTitle: string;
    passwordChangePlanned: string;
    tokensTitle: string;
    tokensDescription: string;
    plannedBadge: string;
    tokensPlannedNotice: string;
  };
  ingest: {
    title: string;
    subtitle: string;
    previewBadge: string;
    previewBanner: string;
    keysTitle: string;
    keysDescription: string;
    issueKeyButton: string;
    colKeyName: string;
    colTargetTeam: string;
    colScope: string;
    colLastUsed: string;
    colStatus: string;
    keysEmpty: string;
    rulesTitle: string;
    rulesDescription: string;
    targetTeamLabel: string;
    ingestModeLabel: string;
    modeCreateNew: string;
    modeAppendExisting: string;
    logsTitle: string;
    logsDescription: string;
    colReceivedAt: string;
    colSourceKey: string;
    colDataset: string;
    colEpisodeCount: string;
    colLogStatus: string;
    colDetail: string;
    logsEmpty: string;
  };
}

const MESSAGES: Record<Locale, AppMessages> = {
  ja: {
    auth: {
      subtitle: "Robotics Dataset Inspection & Curation Platform",
      languageLabel: "言語 / Language",
      loginTitle: "ログイン",
      loginDescription: "アカウント情報を入力してサインインしてください。",
      registerTitle: "アカウント作成",
      registerDescription: "新しい TickLab アカウントを作成します。",
      usernameLabel: "名前（ユーザー名）",
      usernameRegisterLabel: "名前（ユーザー名）",
      usernamePlaceholder: "例: alice01（半角英数字のみ）",
      usernameRegisterPlaceholder: "例: alice01（半角英数字 {min}〜{max}文字）",
      usernameHint: "半角英数字 {min}〜{max}文字・記号不可",
      displayNameLabel: "表示名（任意）",
      displayNamePlaceholder: "未入力の場合はユーザー名が使用されます",
      passwordLabel: "パスワード",
      passwordRegisterLabel: "パスワード（必須）",
      passwordHint: "半角英数字 {min}〜{max}文字・記号不可",
      passwordPlaceholder: "半角英数字のみ ({min}〜{max}文字)",
      passwordRegisterPlaceholder: "半角英数字 {min}〜{max}文字（記号不可）",
      confirmPasswordLabel: "パスワード（確認）",
      confirmPasswordPlaceholder: "同じパスワードを再入力",
      showPasswordAria: "パスワードを表示",
      hidePasswordAria: "パスワードを隠す",
      showConfirmPasswordAria: "確認用パスワードを表示",
      hideConfirmPasswordAria: "確認用パスワードを隠す",
      ruleLength: "文字数が {min}〜{max} 文字以内",
      ruleAlphanumeric: "半角英数字のみ（記号・スペース・全角不可）",
      ruleMatch: "確認用パスワードと一致",
      loginSubmit: "ログイン",
      loginSubmitting: "ログイン中...",
      registerSubmit: "アカウントを作成",
      registerSubmitting: "アカウント作成中...",
      noAccountPrompt: "アカウントをお持ちでないですか？",
      goToRegisterLink: "アカウント作成はこちら",
      hasAccountPrompt: "すでにアカウントをお持ちですか？",
      goToLoginLink: "ログインはこちら",
      registrationDisabled:
        "現在、新規アカウント登録はサーバー設定（TICKLAB_ALLOW_REGISTRATION）により無効化されています。",
      devModeTitle: "開発用モード",
      devModeBadge: "DEV ONLY",
      devModeDescription:
        "ローカル開発・動作確認専用です（TICKLAB_DEV_AUTH_MODE=true）。共有環境や本番運用では無効化してください。",
      devModeButton: "開発モードでログイン",
      devModeLoggingIn: "開発モードでログイン中...",
      retryConnection: "再試行",
      loginFailedFallback: "ログインに失敗しました。",
      registerFailedFallback: "アカウント作成に失敗しました。",
      devLoginFailedFallback: "開発モードでのログインに失敗しました。",
    },
    validation: {
      usernameRequired: "名前は半角英数字{min}〜{max}文字で入力してください。",
      usernameForbiddenChars:
        "名前に記号・スペース・全角文字は使用できません（半角英数字 A-Z, a-z, 0-9 のみ）。",
      usernameInvalidLength:
        "名前は{min}〜{max}文字で入力してください（現在 {length} 文字）。",
      passwordRequired: "パスワードは半角英数字{min}〜{max}文字で入力してください。",
      passwordForbiddenChars:
        "記号・スペース・全角文字は使用できません（半角英数字 A-Z, a-z, 0-9 のみ）。",
      passwordInvalidLength:
        "パスワードは{min}〜{max}文字で入力してください（現在 {length} 文字）。",
      passwordMismatch: "確認用パスワードが一致していません。",
    },
    account: {
      menuTitle: "アカウント",
      devModeBadge: "DEV MODE",
      languageLabel: "表示言語",
      logout: "ログアウト",
      loggingOut: "ログアウト中...",
      logoutFailed: "ログアウトに失敗しました: {detail}",
      logoutFailedFallback: "ログアウトに失敗しました。通信状況を確認して再度お試しください。",
    },
    status: {
      checkingAuth: "認証状態を確認しています...",
      sessionExpired:
        "セッションの有効期限が切れたかログアウトされました。再度ログインしてください。",
      authCheckTimeout:
        "認証状態の確認がタイムアウトしました。バックエンドサーバーが起動しているか確認して再試行してください。",
      connectionFailed: "サーバー接続または認証状態の確認に失敗しました: {detail}",
      accountDeleted: "アカウントを完全に削除しました。",
    },
    apiErrors: {
      invalidCredentials: "名前またはパスワードが正しくありません。",
      usernameTaken: "この名前は既に使用されています。",
      reservedUsername: "名前「{username}」は予約語のため登録できません。",
      registrationDisabled: "現在、新規アカウント登録は無効化されています。",
      devModeDisabled: "このサーバーでは開発用モードのログインが無効化されています。",
      devAccountUnavailable: "開発用アカウントが利用できません。",
      rateLimited: "認証試行回数が上限に達しました。{seconds} 秒後に再試行してください。",
      crossSiteBlocked: "クロスサイトリクエストがブロックされました。",
      originNotAllowed: "許可されていない送信元からのリクエストです。",
      authRequired: "ログインが必要です。",
      passwordFormatInvalid:
        "パスワードは半角英数字（A-Z, a-z, 0-9）の 5〜20 文字で入力してください（記号不可）。",
      usernameFormatInvalid:
        "名前は半角英数字（A-Z, a-z, 0-9）の 3〜32 文字で入力してください（記号不可）。",
      displayNameTooLong: "表示名は 64 文字以内で入力してください。",
      displayNameControlChars: "表示名に使用できない制御文字が含まれています。",
      currentPasswordIncorrect: "現在のパスワードが正しくありません。",
      devAccountDeleteForbidden: "開発モードアカウント（dev）は削除できません。",
      ownedSharedTeamsBlocking:
        "アカウントを削除する前に、オーナーを務めている共有チームの権限を移譲するか、空チームを削除してください。",
    },
    team: {
      personalTag: "個人",
      defaultTag: "共有",
      readOnlyBadge: "閲覧専用",
      manageButton: "チーム設定",
      modalTitle: "チーム・ワークスペース管理",
      modalDescription: "メンバーの追加・ロール・個別権限、データセットの移動や削除、チーム作成を管理します。",
      tabMembers: "メンバー",
      tabDatasets: "データセット",
      tabSettings: "チーム設定 / 新規作成",
      createTeamTitle: "新しいチームを作成",
      createTeamPlaceholder: "例: Robotics Lab",
      createTeamButton: "チームを作成",
      creatingTeam: "作成中...",
      renameTeamTitle: "チーム名を変更",
      renameTeamButton: "名前を保存",
      deleteTeamTitle: "チームを削除",
      deleteTeamDescription: "データセットが空の共有チームのみ削除できます（Personal / Default チームは削除不可）。",
      deleteTeamButton: "このチームを削除",
      deleteTeamConfirmTitle: "チームを削除しますか？",
      deleteTeamConfirmBody: "チーム「{name}」を削除します。この操作は元に戻せません。",
      personalReadonlyNotice: "Personal チームはあなた専用のワークスペースのため、メンバーの追加や削除はできません。",
      addMemberTitle: "メンバーを追加（ユーザー名指定）",
      usernamePlaceholder: "既存ユーザー名を入力",
      addMemberButton: "追加",
      addingMember: "追加中...",
      customPermissionsLabel: "個別権限オーバーライド（任意）",
      savePermissions: "保存",
      cancelEdit: "キャンセル",
      editMember: "権限編集",
      removeMember: "削除",
      leaveTeam: "チームから退出",
      leaveTeamConfirmTitle: "チームから退出しますか？",
      leaveTeamConfirmBody: "「{name}」から退出すると、このチームのデータセットにアクセスできなくなります。",
      transferOwnership: "オーナー移譲",
      transferConfirmTitle: "オーナー権限を移譲しますか？",
      transferConfirmBody: "「{username}」にオーナー権限を移譲します。あなたは Admin ロールになります。",
      noDatasets: "このチームにはデータセットがありません。",
      moveDatasetLabel: "移動先チーム",
      moveButton: "移動",
      deleteDatasetButton: "削除",
      deleteDatasetConfirmTitle: "データセットを削除しますか？",
      deleteDatasetConfirmBody:
        "データセット「{id}」を削除します。ローカルリンク（シンボリックリンク）の場合はリンクのみ解除され、元のディレクトリは保持されます。",
      roleOwner: "Owner",
      roleAdmin: "Admin",
      roleEditor: "Editor",
      roleViewer: "Viewer",
      roleCustom: "Custom",
      permEdit: "キュレーション編集",
      permImport: "インポート / スキャン",
      permExport: "ZIP エクスポート",
      permDeleteDataset: "データセット削除",
      permMoveDataset: "チーム間移動",
      permManageMembers: "メンバー管理",
      cancel: "キャンセル",
      confirm: "実行",
    },
    nav: {
      home: "ホーム",
      datasets: "データセット",
      team: "チーム",
      ingest: "ロボット連携",
      settings: "設定",
      workspaceLabel: "ワークスペース",
      noTeams: "チームなし",
      manageTeamLink: "チーム管理",
      showTutorial: "チュートリアルを表示",
    },
    home: {
      title: "データセット",
      subtitle: "選択中チームのデータセット一覧です。行をクリックしてキュレーションスタジオを開きます。",
      searchPlaceholder: "データセット名・ロボット種別で検索...",
      importButton: "インポート",
      rescanButton: "再スキャン",
      rescanningButton: "スキャン中...",
      colName: "データセット名",
      colRobot: "ロボット",
      colEpisodes: "エピソード",
      colFrames: "総フレーム",
      colFps: "FPS",
      colCameras: "カメラ",
      colUpdated: "更新日時",
      colActions: "操作",
      openStudio: "開く",
      emptyTitle: "このチームにデータセットがありません",
      emptyDescription: "ZIP アップロードまたはローカルフォルダから LeRobot v3.0+ データセットをインポートしてください。",
      noMatchTitle: "一致するデータセットが見つかりません",
      noMatchDescription: "検索条件を変更するかクリアしてください。",
      deletedTag: "削除済み {count}",
      datasetCount: "{count} 件",
    },
    studio: {
      backToDatasets: "Datasets",
      datasetNotFoundTitle: "データセットが見つかりません",
      datasetNotFoundDescription: "削除されたか、このデータセットへのアクセス権限がありません。",
      returnHome: "データセット一覧に戻る",
      loadingDataset: "データセットを読み込み中...",
    },
    settingsPage: {
      title: "設定",
      subtitle: "キュレーションスタジオの再生動作・表示言語・アカウント設定を管理します。",
      sectionGeneral: "一般・再生設定",
      sectionAccount: "アカウント",
      sectionTokens: "個人用 API トークン",
      generalTitle: "再生・表示設定",
      generalDescription: "変更内容はブラウザに自動保存され、キュレーションスタジオに即時反映されます。",
      autoPlayLabel: "エピソード選択時に自動再生",
      autoPlayDescription: "エピソードを切り替えたときに先頭から自動的に再生を開始します。",
      showDeletedLabel: "削除済みエピソードを表示",
      showDeletedDescription: "論理削除されたエピソードをサイドバーの一覧に表示します。",
      confirmDeleteLabel: "削除前に確認ダイアログを表示",
      confirmDeleteDescription: "エピソード削除操作の前に確認モーダルを表示します。",
      playbackRateLabel: "デフォルト再生速度",
      playbackRateDescription: "スタジオ起動時および初期再生時の基準再生速度を設定します。",
      languageLabel: "表示言語",
      languageDescription: "UI 全体の表示言語（日本語 / English）を切り替えます。",
      accountTitle: "アカウント情報",
      accountDescription: "現在サインインしているアカウントとセッション情報です。",
      usernameField: "ユーザー名",
      displayNameField: "表示名",
      authModeField: "認証方式",
      sessionExpiresField: "セッション有効期限",
      passwordChangeTitle: "パスワード変更",
      passwordChangePlanned: "パスワード変更 API は今後のアップデートで実装予定です。",
      tokensTitle: "個人用 API トークン",
      tokensDescription: "CLI や外部スクリプトから TickLab API へアクセスするためのトークン管理領域です。",
      plannedBadge: "今後対応予定",
      tokensPlannedNotice: "トークン発行・失効のバックエンド API は次期フェーズで実装予定です。",
    },
    ingest: {
      title: "ロボット連携・自動インポート",
      subtitle: "実機ロボットやエッジノードからの LeRobot データセット自動受信設定を管理します。",
      previewBadge: "UI プレビュー",
      previewBanner: "自動インポート用バックエンド API および Ingest キー認証は次期フェーズで実装予定です。現在は画面構成プレビューとして表示しています。",
      keysTitle: "Ingest API キー",
      keysDescription: "チームに紐づく送信専用キーの発行・失効を管理します。",
      issueKeyButton: "新規キー発行",
      colKeyName: "キー名",
      colTargetTeam: "対象チーム",
      colScope: "権限スコープ",
      colLastUsed: "最終使用日時",
      colStatus: "ステータス",
      keysEmpty: "発行済みの Ingest API キーはありません。",
      rulesTitle: "送信先ルール",
      rulesDescription: "受信データの格納先チームと追記ポリシーを定義します。",
      targetTeamLabel: "受け入れ先チーム",
      ingestModeLabel: "取り込みモード",
      modeCreateNew: "新規データセットとして作成",
      modeAppendExisting: "既存データセットへエピソードを追記",
      logsTitle: "自動受信ログ",
      logsDescription: "ロボットからの送信・バリデーション・登録履歴を確認します。",
      colReceivedAt: "受信時刻",
      colSourceKey: "送信元キー",
      colDataset: "データセット",
      colEpisodeCount: "エピソード数",
      colLogStatus: "ステータス",
      colDetail: "詳細",
      logsEmpty: "自動受信履歴はまだありません。",
    },
  },
  en: {
    auth: {
      subtitle: "Robotics Dataset Inspection & Curation Platform",
      languageLabel: "Language",
      loginTitle: "Sign In",
      loginDescription: "Enter your account credentials to continue.",
      registerTitle: "Create Account",
      registerDescription: "Create a new TickLab account.",
      usernameLabel: "Username",
      usernameRegisterLabel: "Username",
      usernamePlaceholder: "e.g. alice01 (alphanumeric only)",
      usernameRegisterPlaceholder: "e.g. alice01 ({min}–{max} alphanumeric chars)",
      usernameHint: "{min}–{max} alphanumeric chars, no symbols",
      displayNameLabel: "Display name (optional)",
      displayNamePlaceholder: "Defaults to username if left blank",
      passwordLabel: "Password",
      passwordRegisterLabel: "Password (required)",
      passwordHint: "{min}–{max} alphanumeric chars, no symbols",
      passwordPlaceholder: "Alphanumeric only ({min}–{max} chars)",
      passwordRegisterPlaceholder: "{min}–{max} alphanumeric chars (no symbols)",
      confirmPasswordLabel: "Confirm password",
      confirmPasswordPlaceholder: "Re-enter the same password",
      showPasswordAria: "Show password",
      hidePasswordAria: "Hide password",
      showConfirmPasswordAria: "Show confirmation password",
      hideConfirmPasswordAria: "Hide confirmation password",
      ruleLength: "Between {min} and {max} characters",
      ruleAlphanumeric: "Half-width alphanumeric only (no symbols, spaces, or non-ASCII)",
      ruleMatch: "Matches confirmation password",
      loginSubmit: "Sign In",
      loginSubmitting: "Signing in...",
      registerSubmit: "Create Account",
      registerSubmitting: "Creating account...",
      noAccountPrompt: "Don't have an account?",
      goToRegisterLink: "Create an account",
      hasAccountPrompt: "Already have an account?",
      goToLoginLink: "Sign in",
      registrationDisabled:
        "New account registration is currently disabled by server configuration (TICKLAB_ALLOW_REGISTRATION).",
      devModeTitle: "Development Mode",
      devModeBadge: "DEV ONLY",
      devModeDescription:
        "For local development and verification only (TICKLAB_DEV_AUTH_MODE=true). Keep disabled in shared or production environments.",
      devModeButton: "Sign in with Dev Mode",
      devModeLoggingIn: "Signing in with Dev Mode...",
      retryConnection: "Retry",
      loginFailedFallback: "Failed to sign in.",
      registerFailedFallback: "Failed to create account.",
      devLoginFailedFallback: "Failed to sign in with Dev Mode.",
    },
    validation: {
      usernameRequired: "Username must be {min} to {max} half-width alphanumeric characters.",
      usernameForbiddenChars:
        "Symbols, spaces, and non-ASCII characters are not allowed in username (A-Z, a-z, 0-9 only).",
      usernameInvalidLength:
        "Username must be {min} to {max} characters (currently {length}).",
      passwordRequired:
        "Password must be {min} to {max} half-width alphanumeric characters.",
      passwordForbiddenChars:
        "Symbols, spaces, and non-ASCII characters are not allowed (A-Z, a-z, 0-9 only).",
      passwordInvalidLength:
        "Password must be {min} to {max} characters (currently {length}).",
      passwordMismatch: "Confirmation password does not match.",
    },
    account: {
      menuTitle: "Account",
      devModeBadge: "DEV MODE",
      languageLabel: "Language",
      logout: "Sign out",
      loggingOut: "Signing out...",
      logoutFailed: "Failed to sign out: {detail}",
      logoutFailedFallback: "Failed to sign out. Please check your connection and try again.",
    },
    status: {
      checkingAuth: "Checking authentication status...",
      sessionExpired: "Your session expired or you were signed out. Please sign in again.",
      authCheckTimeout:
        "Authentication check timed out. Make sure the backend server is running and try again.",
      connectionFailed: "Failed to verify server connection or session: {detail}",
      accountDeleted: "Your account has been permanently deleted.",
    },
    apiErrors: {
      invalidCredentials: "Invalid username or password.",
      usernameTaken: "This username is already taken.",
      reservedUsername: "Username '{username}' is reserved and cannot be registered.",
      registrationDisabled: "Account registration is currently disabled.",
      devModeDisabled: "Development mode login is disabled on this server.",
      devAccountUnavailable: "Development account is unavailable.",
      rateLimited: "Too many authentication attempts. Please try again in {seconds} seconds.",
      crossSiteBlocked: "Cross-site request blocked.",
      originNotAllowed: "Request origin is not allowed.",
      authRequired: "Authentication required.",
      passwordFormatInvalid:
        "Password must be 5 to 20 half-width alphanumeric characters (A-Z, a-z, 0-9; symbols are not allowed).",
      usernameFormatInvalid:
        "Username must be 3 to 32 half-width alphanumeric characters (A-Z, a-z, 0-9; symbols are not allowed).",
      displayNameTooLong: "Display name must be at most 64 characters.",
      displayNameControlChars: "Display name contains invalid control characters.",
      currentPasswordIncorrect: "Current password is incorrect.",
      devAccountDeleteForbidden: "The development account cannot be deleted.",
      ownedSharedTeamsBlocking:
        "Transfer ownership of or delete shared teams you own before deleting your account.",
    },
    team: {
      personalTag: "Personal",
      defaultTag: "Shared",
      readOnlyBadge: "Read-only",
      manageButton: "Team Settings",
      modalTitle: "Team & Workspace Management",
      modalDescription: "Manage team members, roles, custom permissions, dataset transfers, and new teams.",
      tabMembers: "Members",
      tabDatasets: "Datasets",
      tabSettings: "Settings / New Team",
      createTeamTitle: "Create New Team",
      createTeamPlaceholder: "e.g. Robotics Lab",
      createTeamButton: "Create Team",
      creatingTeam: "Creating...",
      renameTeamTitle: "Rename Team",
      renameTeamButton: "Save Name",
      deleteTeamTitle: "Delete Team",
      deleteTeamDescription: "Only empty shared teams can be deleted (Personal and Default teams cannot be deleted).",
      deleteTeamButton: "Delete Team",
      deleteTeamConfirmTitle: "Delete this team?",
      deleteTeamConfirmBody: "Delete team \"{name}\"? This action cannot be undone.",
      personalReadonlyNotice: "Personal workspaces are private to your account and cannot have additional members.",
      addMemberTitle: "Add Member by Username",
      usernamePlaceholder: "Existing username",
      addMemberButton: "Add",
      addingMember: "Adding...",
      customPermissionsLabel: "Granular Permission Overrides (optional)",
      savePermissions: "Save",
      cancelEdit: "Cancel",
      editMember: "Edit Role",
      removeMember: "Remove",
      leaveTeam: "Leave Team",
      leaveTeamConfirmTitle: "Leave this team?",
      leaveTeamConfirmBody: "Leaving \"{name}\" removes your access to its datasets.",
      transferOwnership: "Transfer Ownership",
      transferConfirmTitle: "Transfer team ownership?",
      transferConfirmBody: "Transfer ownership to \"{username}\"? Your role will become Admin.",
      noDatasets: "No datasets in this team.",
      moveDatasetLabel: "Target team",
      moveButton: "Move",
      deleteDatasetButton: "Delete",
      deleteDatasetConfirmTitle: "Delete this dataset?",
      deleteDatasetConfirmBody:
        "Delete dataset \"{id}\"? Linked local directories only unlink the symlink without deleting original source files.",
      roleOwner: "Owner",
      roleAdmin: "Admin",
      roleEditor: "Editor",
      roleViewer: "Viewer",
      roleCustom: "Custom",
      permEdit: "Curation Edit",
      permImport: "Import / Scan",
      permExport: "ZIP Export",
      permDeleteDataset: "Delete Dataset",
      permMoveDataset: "Move Dataset",
      permManageMembers: "Manage Members",
      cancel: "Cancel",
      confirm: "Confirm",
    },
    nav: {
      home: "Home",
      datasets: "Datasets",
      team: "Team",
      ingest: "Ingest",
      settings: "Settings",
      workspaceLabel: "Workspace",
      noTeams: "No teams",
      manageTeamLink: "Manage team",
      showTutorial: "Show Tutorial",
    },
    home: {
      title: "Datasets",
      subtitle: "Datasets in the selected team workspace. Click a row to open Curation Studio.",
      searchPlaceholder: "Filter by dataset name or robot type...",
      importButton: "Import",
      rescanButton: "Rescan",
      rescanningButton: "Scanning...",
      colName: "Dataset",
      colRobot: "Robot",
      colEpisodes: "Episodes",
      colFrames: "Frames",
      colFps: "FPS",
      colCameras: "Cameras",
      colUpdated: "Updated",
      colActions: "Actions",
      openStudio: "Open",
      emptyTitle: "No datasets in this team",
      emptyDescription: "Import a LeRobot v3.0+ dataset via ZIP upload or local directory link/copy.",
      noMatchTitle: "No matching datasets",
      noMatchDescription: "Adjust or clear the search filter.",
      deletedTag: "{count} deleted",
      datasetCount: "{count} datasets",
    },
    studio: {
      backToDatasets: "Datasets",
      datasetNotFoundTitle: "Dataset not found",
      datasetNotFoundDescription: "The dataset may have been deleted or you no longer have access.",
      returnHome: "Back to Datasets",
      loadingDataset: "Loading dataset...",
    },
    settingsPage: {
      title: "Settings",
      subtitle: "Configure studio playback defaults, interface language, and account preferences.",
      sectionGeneral: "General & Playback",
      sectionAccount: "Account",
      sectionTokens: "Personal API Tokens",
      generalTitle: "Playback & Display",
      generalDescription: "Preferences are saved locally and applied immediately in Curation Studio.",
      autoPlayLabel: "Auto-play on episode selection",
      autoPlayDescription: "Automatically start playback when selecting a different episode.",
      showDeletedLabel: "Show deleted episodes",
      showDeletedDescription: "Include soft-deleted episodes in the studio episode sidebar.",
      confirmDeleteLabel: "Confirm before delete",
      confirmDeleteDescription: "Prompt with a confirmation dialog before soft-deleting an episode.",
      playbackRateLabel: "Default playback speed",
      playbackRateDescription: "Initial playback rate used when opening Curation Studio.",
      languageLabel: "Interface language",
      languageDescription: "Switch the application language between Japanese and English.",
      accountTitle: "Account Information",
      accountDescription: "Current signed-in user profile and session status.",
      usernameField: "Username",
      displayNameField: "Display Name",
      authModeField: "Auth Mode",
      sessionExpiresField: "Session Expires",
      passwordChangeTitle: "Password Change",
      passwordChangePlanned: "Password update API is scheduled for a future release.",
      tokensTitle: "Personal API Tokens",
      tokensDescription: "Scoped tokens for accessing TickLab APIs from CLI tools or scripts.",
      plannedBadge: "Planned",
      tokensPlannedNotice: "Backend APIs for issuing and revoking personal tokens will be added in a follow-up phase.",
    },
    ingest: {
      title: "Robot Ingest & Auto-Import",
      subtitle: "Configure automated dataset ingestion from robot controllers and edge nodes.",
      previewBadge: "UI Preview",
      previewBanner: "Backend ingest APIs and scoped ingest key authentication are planned for the next phase. This page currently previews the management layout.",
      keysTitle: "Ingest API Keys",
      keysDescription: "Issue and revoke team-scoped ingestion keys for automated uploads.",
      issueKeyButton: "New Key",
      colKeyName: "Key Name",
      colTargetTeam: "Target Team",
      colScope: "Scope",
      colLastUsed: "Last Used",
      colStatus: "Status",
      keysEmpty: "No ingest API keys issued yet.",
      rulesTitle: "Destination Rules",
      rulesDescription: "Define the target team and append behavior for incoming robot sessions.",
      targetTeamLabel: "Destination Team",
      ingestModeLabel: "Ingest Mode",
      modeCreateNew: "Create new dataset",
      modeAppendExisting: "Append episodes to existing dataset",
      logsTitle: "Ingest Activity Log",
      logsDescription: "Inspect recent automated uploads, validation results, and errors.",
      colReceivedAt: "Received At",
      colSourceKey: "Source Key",
      colDataset: "Dataset",
      colEpisodeCount: "Episodes",
      colLogStatus: "Status",
      colDetail: "Detail",
      logsEmpty: "No automated ingest events recorded yet.",
    },
  },
};

const localeListeners = new Set<() => void>();
let cachedRawLocale: string | null | undefined;
let cachedLocaleSnapshot: Locale = DEFAULT_LOCALE;

function isSupportedLocale(value: unknown): value is Locale {
  return value === "ja" || value === "en";
}

function getClientLocaleSnapshot(): Locale {
  if (typeof window === "undefined") {
    return DEFAULT_LOCALE;
  }
  try {
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (raw === cachedRawLocale) {
      return cachedLocaleSnapshot;
    }
    cachedRawLocale = raw;
    cachedLocaleSnapshot = isSupportedLocale(raw) ? raw : DEFAULT_LOCALE;
    return cachedLocaleSnapshot;
  } catch {
    return DEFAULT_LOCALE;
  }
}

function getServerLocaleSnapshot(): Locale {
  // Keep SSR and initial client hydration markup identical before post-mount store sync.
  return DEFAULT_LOCALE;
}

function subscribeLocale(onStoreChange: () => void): () => void {
  localeListeners.add(onStoreChange);
  if (typeof window === "undefined") {
    return () => {
      localeListeners.delete(onStoreChange);
    };
  }

  const handleStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === LOCALE_STORAGE_KEY) {
      cachedRawLocale = undefined;
      onStoreChange();
    }
  };
  window.addEventListener("storage", handleStorage);
  return () => {
    localeListeners.delete(onStoreChange);
    window.removeEventListener("storage", handleStorage);
  };
}

export function setAppLocale(nextLocale: Locale): void {
  cachedRawLocale = nextLocale;
  cachedLocaleSnapshot = nextLocale;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, nextLocale);
    } catch {
      // Ignore storage quota or private-mode exceptions.
    }
  }
  localeListeners.forEach((listener) => listener());
}

export function getMessages(locale: Locale): AppMessages {
  return MESSAGES[locale] ?? MESSAGES[DEFAULT_LOCALE];
}

export function formatMessage(
  template: string,
  params: Record<string, string | number>,
): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    key in params ? String(params[key]) : match,
  );
}

export function translateAuthApiError(rawMessage: string, locale: Locale): string {
  const m = getMessages(locale).apiErrors;
  const trimmed = rawMessage.trim();

  if (trimmed === "Invalid username or password.") {
    return m.invalidCredentials;
  }
  if (trimmed === "This username is already taken.") {
    return m.usernameTaken;
  }
  if (trimmed === "Account registration is currently disabled.") {
    return m.registrationDisabled;
  }
  if (trimmed === "Development mode login is disabled on this server.") {
    return m.devModeDisabled;
  }
  if (trimmed === "Development account is unavailable.") {
    return m.devAccountUnavailable;
  }
  if (trimmed === "Cross-site request blocked.") {
    return m.crossSiteBlocked;
  }
  if (trimmed === "Request origin is not allowed.") {
    return m.originNotAllowed;
  }
  if (trimmed === "Authentication required.") {
    return m.authRequired;
  }
  if (trimmed === "Request timed out.") {
    return getMessages(locale).status.authCheckTimeout;
  }
  if (
    trimmed ===
    "Password must be 5 to 20 half-width alphanumeric characters (A-Z, a-z, 0-9; symbols are not allowed)."
  ) {
    return m.passwordFormatInvalid;
  }
  if (
    trimmed ===
    "Username must be 3 to 32 half-width alphanumeric characters (A-Z, a-z, 0-9; symbols are not allowed)."
  ) {
    return m.usernameFormatInvalid;
  }
  if (trimmed === "Display name must be at most 64 characters.") {
    return m.displayNameTooLong;
  }
  if (trimmed === "Display name contains invalid control characters.") {
    return m.displayNameControlChars;
  }
  if (trimmed === "Current password is incorrect.") {
    return m.currentPasswordIncorrect;
  }
  if (trimmed === "Development account cannot be deleted.") {
    return m.devAccountDeleteForbidden;
  }
  if (
    trimmed ===
    "Transfer ownership of or delete shared teams you own before deleting your account."
  ) {
    return m.ownedSharedTeamsBlocking;
  }

  const reservedMatch = /^Username '(.+?)' is reserved and cannot be registered\.$/.exec(trimmed);
  if (reservedMatch) {
    return formatMessage(m.reservedUsername, { username: reservedMatch[1] });
  }

  const rateLimitMatch =
    /^Too many authentication attempts\. Please try again in (\d+) seconds\.$/.exec(trimmed);
  if (rateLimitMatch) {
    return formatMessage(m.rateLimited, { seconds: rateLimitMatch[1] });
  }

  return rawMessage;
}

export function useLocale() {
  const locale = useSyncExternalStore(
    subscribeLocale,
    getClientLocaleSnapshot,
    getServerLocaleSnapshot,
  );

  const setLocale = useCallback((next: Locale) => {
    setAppLocale(next);
  }, []);

  return {
    locale,
    setLocale,
    messages: getMessages(locale),
  };
}
