"use client";

import {
  createContext,
  useContext,
  useEffect,
  useState,
  useCallback,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  GoogleAuthProvider,
  type User,
} from "firebase/auth";
import { doc, onSnapshot } from "firebase/firestore";
import { auth, db } from "@/lib/firebase";
import { subscribeToMembers } from "@/lib/firestore";
import { isMemberActive, type Member } from "@/lib/mess";
import { isSuperAdminEmail } from "@/lib/roles";
import toast from "react-hot-toast";

type AccessDeniedReason = "inactive" | "not-member" | "removed" | null;

interface AuthContextValue {
  user: User | null;
  loading: boolean;
  sessionLoading: boolean;
  sessionError: string | null;
  accessLoading: boolean;
  isAdmin: boolean;
  isSuperAdmin: boolean;
  canDeleteNotifications: boolean;
  hasAccess: boolean;
  accessDeniedReason: AccessDeniedReason;
  members: Member[];
  userProfilePhotoURL: string | null;
  profileVersion: number;
  signInWithGoogle: () => Promise<void>;
  retrySessionSync: () => void;
  refreshUserProfile: () => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

interface SessionTokenResult {
  claimsChanged: boolean;
  photoSyncFailed: boolean;
}

async function postSessionToken(
  idToken: string,
  signal: AbortSignal
): Promise<SessionTokenResult> {
  const response = await fetch("/api/auth/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ idToken }),
    cache: "no-store",
    signal,
  });

  let result: unknown;
  try {
    result = await response.json();
  } catch {
    throw new Error("The secure session service returned an invalid response.");
  }
  if (!response.ok) {
    throw new Error(
      isRecord(result) && typeof result.error === "string"
        ? result.error
        : "Could not establish a secure session."
    );
  }

  return {
    claimsChanged: isRecord(result) && result.claimsChanged === true,
    photoSyncFailed: isRecord(result) && result.photoSyncFailed === true,
  };
}

async function syncSessionCookie(user: User, signal: AbortSignal): Promise<void> {
  const initialSync = await postSessionToken(
    await user.getIdToken(false),
    signal
  );
  if (initialSync.photoSyncFailed) {
    console.error("Member profile photo sync did not complete.");
  }
  if (initialSync.claimsChanged) {
    const refreshedSync = await postSessionToken(await user.getIdToken(true), signal);
    if (refreshedSync.photoSyncFailed) {
      console.error("Member profile photo sync did not complete.");
    }
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(() => auth.currentUser);
  const [loading, setLoading] = useState(() => auth.currentUser === null);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [sessionRetryCount, setSessionRetryCount] = useState(0);
  const [members, setMembers] = useState<Member[]>([]);
  const [membersReady, setMembersReady] = useState(false);
  const [userProfile, setUserProfile] = useState<{
    uid: string;
    photoURL: string | null;
  } | null>(null);
  const [profileVersion, setProfileVersion] = useState(0);
  const sessionSyncRef = useRef<{
    uid: string;
    controller: AbortController;
    promise: Promise<void>;
  } | null>(null);

  const currentMember = useMemo(() => {
    if (!user) return null;
    const normalizedEmail = user.email?.trim().toLowerCase();
    if (!normalizedEmail) return null;

    return (
      members.find(
        (member) => member.email.trim().toLowerCase() === normalizedEmail
      ) ?? null
    );
  }, [user, members]);

  const isSuperAdmin = useMemo(() => {
    return isSuperAdminEmail(user?.email);
  }, [user]);

  const canDeleteNotifications = useMemo(() => isSuperAdmin, [isSuperAdmin]);

  const isAdmin = useMemo(() => {
    if (!user?.email) return false;
    return isSuperAdminEmail(user.email) || (
      Boolean(currentMember?.isAdmin) &&
      isMemberActive(currentMember)
    );
  }, [user, currentMember]);

  const accessDeniedReason = useMemo<AccessDeniedReason>(() => {
    if (!user) return null;
    if (isAdmin) return null;
    if (!currentMember) return "not-member";

    if (currentMember.isBlocked || currentMember.isRemoved) {
      return "removed";
    }

    if (currentMember.status === "inactive") {
      return "inactive";
    }

    return isMemberActive(currentMember) ? null : "inactive";
  }, [user, isAdmin, currentMember]);

  const hasAccess = useMemo(() => {
    return !accessDeniedReason;
  }, [accessDeniedReason]);

  const accessLoading = Boolean(user && !isSuperAdmin && !membersReady);

  const ensureSessionCookie = useCallback((firebaseUser: User) => {
    const pendingSync = sessionSyncRef.current;
    if (
      pendingSync?.uid === firebaseUser.uid &&
      !pendingSync.controller.signal.aborted
    ) {
      return pendingSync.promise;
    }

    const controller = new AbortController();
    setSessionLoading(true);
    setSessionError(null);
    const promise = syncSessionCookie(firebaseUser, controller.signal)
      .then(() => {
        if (controller.signal.aborted) return;
        setSessionError(null);
        setSessionLoading(false);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        console.error("Failed to establish the server session.");
        setSessionError(
          error instanceof Error
            ? error.message
            : "Could not establish a secure session. Please retry."
        );
        setSessionLoading(false);
        toast.error("Could not establish a secure session. Please retry.");
        throw error;
      });

    sessionSyncRef.current = {
      uid: firebaseUser.uid,
      controller,
      promise,
    };
    void promise.catch(() => {});
    return promise;
  }, []);

  useEffect(() => {
    let activeController: AbortController | null = null;
    const unsubscribe = onAuthStateChanged(auth, (firebaseUser) => {
      activeController?.abort();
      setUser(firebaseUser);
      setLoading(false);
      setMembersReady(false);
      if (!firebaseUser) {
        activeController = null;
        sessionSyncRef.current?.controller.abort();
        sessionSyncRef.current = null;
        setMembers([]);
        setSessionLoading(false);
        setSessionError(null);
      } else {
        const syncPromise = ensureSessionCookie(firebaseUser);
        activeController = sessionSyncRef.current?.controller ?? null;
        void syncPromise.catch(() => {});
      }
    });

    return () => {
      activeController?.abort();
      if (activeController && sessionSyncRef.current?.controller === activeController) {
        sessionSyncRef.current = null;
      }
      unsubscribe();
    };
  }, [ensureSessionCookie, sessionRetryCount]);

  useEffect(() => {
    if (!user) return;

    const unsubscribe = subscribeToMembers(
      (fetchedMembers) => {
        setMembers(fetchedMembers);
        setMembersReady(true);
      },
      (error) => {
        console.error("Failed to subscribe to members:", error);
        setMembers([]);
        setMembersReady(true);
      }
    );

    return unsubscribe;
  }, [user]);

  useEffect(() => {
    if (!user) return;

    return onSnapshot(
      doc(db, "users", user.uid),
      (snapshot) => {
        const photoURL = snapshot.data()?.photoURL;
        setUserProfile({
          uid: user.uid,
          photoURL: typeof photoURL === "string" ? photoURL : null,
        });
      },
      (error) => {
        console.error("Failed to subscribe to the signed-in user profile:", error);
        setUserProfile({ uid: user.uid, photoURL: null });
      }
    );
  }, [user]);

  const userProfilePhotoURL = userProfile && userProfile.uid === user?.uid
    ? userProfile.photoURL
    : null;

  const signInWithGoogle = useCallback(async () => {
    const provider = new GoogleAuthProvider();
    const credential = await signInWithPopup(auth, provider);
    await ensureSessionCookie(credential.user);
  }, [ensureSessionCookie]);

  const retrySessionSync = useCallback(() => {
    setSessionRetryCount((count) => count + 1);
    setSessionLoading(true);
    setSessionError(null);
  }, []);

  const refreshUserProfile = useCallback(async () => {
    const currentUser = auth.currentUser;
    if (!currentUser) {
      throw new Error("The signed-in user is no longer available.");
    }

    await currentUser.reload();
    setProfileVersion((version) => version + 1);
  }, []);

  const logout = useCallback(async () => {
    const pendingSync = sessionSyncRef.current;
    pendingSync?.controller.abort();
    await pendingSync?.promise.catch(() => {});

    let cookieClearFailed = false;
    try {
      const response = await fetch("/api/auth/session", {
        method: "DELETE",
        cache: "no-store",
      });
      if (!response.ok) cookieClearFailed = true;
    } catch {
      cookieClearFailed = true;
      console.error("Failed to clear the server session cookie.");
    }

    let signOutError: unknown;
    try {
      await signOut(auth);
    } catch (error) {
      signOutError = error;
      console.error("Logout failed:", error);
    } finally {
      setUser(null);
      setLoading(false);
      setSessionLoading(false);
      setSessionError(null);
      setMembers([]);
      setMembersReady(false);
    }

    if (cookieClearFailed) {
      toast.error("Signed out, but the server session cookie could not be cleared.");
    }
    if (signOutError) throw signOutError;
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        sessionLoading,
        sessionError,
        accessLoading,
        isAdmin,
        isSuperAdmin,
        canDeleteNotifications,
        hasAccess,
        accessDeniedReason,
        members,
        userProfilePhotoURL,
        profileVersion,
        signInWithGoogle,
        retrySessionSync,
        refreshUserProfile,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
