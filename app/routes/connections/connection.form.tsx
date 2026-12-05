import {
  Banner,
  Button,
  Description,
  Fieldset,
  FormWizard,
  FormWizardNav,
  FormWizardProgress,
  Input,
  Select,
  SelectItem,
} from "@cytario/design";
import { zodResolver } from "@hookform/resolvers/zod";
import type { KeyboardEvent } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Controller, useFieldArray, useForm, useWatch } from "react-hook-form";
import {
  useActionData,
  useLocation,
  useNavigation,
  useRouteLoaderData,
  useParams,
  useSubmit,
} from "react-router";

import {
  type ConnectBucketFormData,
  connectionSchema,
  defaultFormValues,
  suggestName,
} from "./connection.schema";
import { GrantLevelHint, grantLevelHint, levelsForGrant } from "./grantLevels";
import { useBucketCatalog } from "./useBucketCatalog";
import { useProviderCatalog } from "./useProviderCatalog";
import { ScopePill } from "~/components/Pills/ScopePill";
import { useOrgPath } from "~/hooks/useOrgPath";
import { RootLoaderResponse } from "~/root";
import { type AccessLevel } from "~/utils/providerCatalog.schema";
import { UPGRADE_LABEL, UPGRADE_NOTE, upgradeUrlFor } from "~/utils/upgrade";

const STEP_LABELS = ["Storage", "Visibility", "Confirm"];
const LAST_STEP = STEP_LABELS.length - 1;

const ACCESS_LEVEL_LABELS: Record<AccessLevel, string> = {
  "read-only": "Read Only",
  annotate: "Annotate",
  "read-write": "Read Write",
  admin: "Admin",
};

const FIELD_TO_STEP: Record<string, number> = {
  providerConnectionId: 0,
  bucketName: 0,
  prefix: 0,
  name: 0,
  grants: 1,
};

const stepForField = (field: string): number | undefined => FIELD_TO_STEP[field.split(".")[0]];

const dtClass = "text-muted-foreground";
const ddClass = "font-[number:var(--font-weight-medium)] text-foreground";

function SummaryRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between">
      <dt className={dtClass}>{label}</dt>
      <dd className={ddClass}>{value}</dd>
    </div>
  );
}

function SummaryList({ label, values }: { label: string; values: string[] }) {
  return (
    <div className="flex flex-col gap-(--spacing-1)">
      <dt className={dtClass}>{label}</dt>
      {values.map((value, i) => (
        <dd key={i} className={ddClass}>
          {value}
        </dd>
      ))}
    </div>
  );
}

interface ConnectionFormProps {
  adminScopes: string[];
  userId: string;
  initialData?: ConnectBucketFormData & { connectionId: string };
  defaultScope?: string;
}

export const ConnectionForm = ({ adminScopes, initialData, defaultScope }: ConnectionFormProps) => {
  const isEditMode = !!initialData;
  const submit = useSubmit();
  const location = useLocation();
  const connectionsPath = useOrgPath()("/");
  const org = useParams().org;
  const { portalUrl } = useRouteLoaderData<RootLoaderResponse>("root") ?? {};
  const actionData = useActionData<{
    errors?: Record<string, string[]>;
    formError?: string;
    status?: string;
  }>();
  const navigation = useNavigation();
  const { catalog, error: catalogError, loading: catalogLoading } = useProviderCatalog();
  const {
    source: bucketSource,
    catalog: bucketCatalog,
    error: bucketCatalogError,
    loading: bucketCatalogLoading,
  } = useBucketCatalog();

  const serverErrors = actionData?.status === "error" ? actionData.errors : undefined;
  const formError = actionData?.status === "error" ? actionData.formError : undefined;
  const isSubmitting = navigation.state === "submitting";

  const initialStep = serverErrors
    ? Object.keys(serverErrors).reduce<number>((acc, field) => {
        const step = stepForField(field);
        return step !== undefined && step < acc ? step : acc;
      }, LAST_STEP)
    : 0;

  const [currentStep, setCurrentStep] = useState(initialStep);

  const { control, handleSubmit, setError, setValue, trigger } = useForm<ConnectBucketFormData>({
    resolver: zodResolver(connectionSchema),
    defaultValues: initialData
      ? { ...defaultFormValues, ...initialData }
      : {
          ...defaultFormValues,
          grants: [
            {
              scope: defaultScope ?? "",
              accessLevel: "read-only" as const,
            },
          ],
        },
    mode: "onTouched",
  });

  const { fields, append, remove } = useFieldArray({ control, name: "grants" });

  useEffect(() => {
    if (!serverErrors) return;
    const earliestStep = Object.keys(serverErrors).reduce<number>((acc, field) => {
      const step = stepForField(field);
      return step !== undefined && step < acc ? step : acc;
    }, LAST_STEP);
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setCurrentStep(earliestStep);
    for (const [field, messages] of Object.entries(serverErrors)) {
      if (messages?.[0]) {
        setError(field as keyof ConnectBucketFormData, { message: messages[0] });
      }
    }
  }, [serverErrors, setError]);

  const providerConnectionId = useWatch({ control, name: "providerConnectionId" });

  // When exactly one provider is selectable there is nothing to choose —
  // preselect it (never overriding an edit form's own value).
  useEffect(() => {
    if (initialData || !catalog || providerConnectionId) return;
    const selectable = catalog.providerConnections.filter(
      (c) => !(c.entitled === false && !c.isPublic),
    );
    if (selectable.length === 1) {
      setValue("providerConnectionId", selectable[0].id, {
        shouldValidate: true,
      });
    }
  }, [catalog, initialData, providerConnectionId, setValue]);
  const bucketName = useWatch({ control, name: "bucketName" });
  const prefix = useWatch({ control, name: "prefix" });
  const nameValue = useWatch({ control, name: "name" });
  const grantsValue = useWatch({ control, name: "grants" });

  const connectionItems: SelectItem[] = useMemo(
    () =>
      (catalog?.providerConnections ?? []).map((c) => {
        if (c.isPublic) return { id: c.id, name: c.name };
        const detail = c.endpoint
          ? `${c.region} (${c.endpoint})`
          : `${c.providerType.toUpperCase()} ${c.region}`;
        return { id: c.id, name: `${c.name} — ${detail}` };
      }),
    [catalog],
  );
  const lockedProviderIds = useMemo(
    () =>
      new Set(
        (catalog?.providerConnections ?? [])
          .filter((c) => c.entitled === false && !c.isPublic)
          .map((c) => c.id),
      ),
    [catalog],
  );
  const hasLockedProviders = lockedProviderIds.size > 0;
  const upgradeUrl = useMemo(
    () => (org ? upgradeUrlFor(org, portalUrl) : undefined),
    [org, portalUrl],
  );

  const bucketItems: SelectItem[] = useMemo(
    () =>
      (bucketCatalog?.buckets ?? [])
        .filter((b) => b.providerConnectionId === providerConnectionId)
        .map((b) => ({ id: b.bucketName, name: b.bucketName })),
    [bucketCatalog, providerConnectionId],
  );
  const selectedProviderIsPublic = useMemo(
    () =>
      (catalog?.providerConnections ?? []).some((c) => c.id === providerConnectionId && c.isPublic),
    [catalog, providerConnectionId],
  );
  const userEditedName = useRef(isEditMode);
  const isAutoUpdatingName = useRef(false);
  const suggestedNameRef = useRef<string | null>(null);

  useEffect(() => {
    // Skip while the name input is focused: a state write here races an
    // in-progress edit (React restores the DOM value mid-keystroke, so the
    // typed text ends up appended to the suggestion). Skip also once the
    // name diverges from the last suggestion — the user edited it — so a
    // late catalog fetch cannot clobber the typed name and concatenate the
    // two (the userEditedName flag alone misses a fill's clear+insert window).
    const el = document.activeElement;
    const nameFocused = el instanceof HTMLInputElement && el.name === "name";
    const nextSuggestion = bucketName ? suggestName(bucketName, prefix ?? "") : "";
    const nameIsUntouched =
      !nameValue || (suggestedNameRef.current !== null && nameValue === suggestedNameRef.current);
    if (!userEditedName.current && !nameFocused && nameIsUntouched) {
      isAutoUpdatingName.current = true;
      suggestedNameRef.current = nextSuggestion;
      setValue("name", nextSuggestion);
      isAutoUpdatingName.current = false;
    }
  }, [bucketName, prefix, nameValue, setValue]);

  const fieldsPerStep: Record<number, Array<keyof ConnectBucketFormData>> = {
    0: ["providerConnectionId", "bucketName", "publicEndpoint", "prefix", "name"],
    1: ["grants"],
  };

  const onSubmit = (data: ConnectBucketFormData) => {
    const formData = new FormData();
    formData.append("name", data.name);
    formData.append("providerConnectionId", data.providerConnectionId);
    formData.append("bucketName", data.bucketName);
    formData.append("prefix", data.prefix ?? "");
    if (selectedProviderIsPublic && data.publicEndpoint) {
      formData.append("publicEndpoint", data.publicEndpoint);
    }
    data.grants.forEach((grant, index) => {
      formData.append(`grants[${index}].scope`, grant.scope);
      formData.append(`grants[${index}].accessLevel`, grant.accessLevel);
    });
    if (isEditMode) {
      formData.append("connectionId", String(initialData.connectionId));
    }
    // An explicit action path resolves without the current search params, so
    // the modal's `?modal=` param would be dropped and the dialog unmounted
    // mid-submit — its error banner would never render. Preserve the search.
    submit(formData, {
      method: isEditMode ? "patch" : "post",
      action: `${connectionsPath}${location.search}`,
    });
  };

  const handleNext = async () => {
    if (currentStep === LAST_STEP) {
      await handleSubmit(onSubmit)();
      return;
    }
    const fieldsToValidate = fieldsPerStep[currentStep];
    if (!fieldsToValidate) return;
    const isValid = await trigger(fieldsToValidate);
    if (isValid) setCurrentStep(currentStep + 1);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLFormElement>) => {
    if (e.key === "Enter" && currentStep < LAST_STEP) {
      e.preventDefault();
      handleNext();
    }
  };

  const scopeItems: SelectItem[] = useMemo(
    () => adminScopes.map((str) => ({ id: str, name: str })),
    [adminScopes],
  );

  const bucketRowId = useMemo(
    () =>
      (bucketCatalog?.buckets ?? []).find(
        (b) => b.providerConnectionId === providerConnectionId && b.bucketName === bucketName,
      )?.id,
    [bucketCatalog, providerConnectionId, bucketName],
  );

  const levelHint = (grantScope: string): string | undefined =>
    grantLevelHint(
      { catalog, loading: catalogLoading, error: catalogError },
      providerConnectionId,
      grantScope,
      bucketRowId,
    );

  const bucketHasRoles = useMemo(
    () =>
      selectedProviderIsPublic ||
      bucketSource !== "portal" ||
      (!!bucketRowId &&
        (catalog?.providerRoles ?? []).some(
          (role) =>
            role.providerConnectionId === providerConnectionId &&
            role.bucketIds.includes(bucketRowId),
        )),
    [catalog, providerConnectionId, bucketRowId, bucketSource, selectedProviderIsPublic],
  );

  const grantSummary = useMemo(
    () =>
      (grantsValue ?? []).map((grant) =>
        grant.accessLevel
          ? `${grant.scope} — ${ACCESS_LEVEL_LABELS[grant.accessLevel]}`
          : grant.scope,
      ),
    [grantsValue],
  );

  return (
    <FormWizard
      currentStep={currentStep}
      totalSteps={STEP_LABELS.length}
      onStepChange={setCurrentStep}
    >
      <div className="flex flex-col gap-(--spacing-6)">
        <FormWizardProgress labels={STEP_LABELS} />

        {formError && (
          <Banner variant="danger" title="Could not save the connection">
            {formError}
          </Banner>
        )}

        {catalogError && (
          <Banner variant="warning" title="Provider catalog unavailable">
            {catalogError} Existing connections keep working; you cannot compose a new one until the
            catalog is reachable.
          </Banner>
        )}

        {hasLockedProviders && (
          <Banner variant="warning" title={UPGRADE_NOTE}>
            Locked providers are listed below but cannot be selected.{" "}
            {upgradeUrl && (
              <a href={upgradeUrl} className="underline" target="_blank" rel="noreferrer">
                {UPGRADE_LABEL}
              </a>
            )}
          </Banner>
        )}

        {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
        <form
          className="flex flex-col gap-(--spacing-6)"
          onSubmit={handleSubmit(onSubmit)}
          onKeyDown={handleKeyDown}
        >
          {currentStep === 0 && (
            <Fieldset>
              <Controller
                name="providerConnectionId"
                control={control}
                render={({ field, fieldState }) => (
                  <Select
                    label="Provider connection"
                    description="The cloud storage account to connect through."
                    items={connectionItems}
                    disabledKeys={lockedProviderIds}
                    isDisabled={catalogLoading || connectionItems.length === 0}
                    selectedKey={field.value || null}
                    onSelectionChange={(key) => {
                      field.onChange(key);
                      setValue("bucketName", "");
                    }}
                    errorMessage={fieldState.error?.message}
                  />
                )}
              />

              <Controller
                name="bucketName"
                control={control}
                render={({ field, fieldState }) =>
                  bucketSource === "portal" && !selectedProviderIsPublic ? (
                    bucketCatalogError ? (
                      <Banner variant="danger" title="Bucket catalog unavailable">
                        {bucketCatalogError} You cannot compose a new connection until the bucket
                        catalog is reachable.
                      </Banner>
                    ) : (
                      <Select
                        label="Bucket"
                        description="Registered buckets under the selected provider connection."
                        items={bucketItems}
                        isDisabled={
                          bucketCatalogLoading || !providerConnectionId || bucketItems.length === 0
                        }
                        selectedKey={field.value || null}
                        onSelectionChange={(key) => field.onChange(key ?? "")}
                        errorMessage={fieldState.error?.message}
                      />
                    )
                  ) : (
                    <Input
                      label="Bucket"
                      description="Name of the S3 bucket."
                      value={field.value}
                      onChange={field.onChange}
                      onBlur={field.onBlur}
                      name={field.name}
                      placeholder="my-bucket"
                      size="lg"
                      errorMessage={fieldState.error?.message}
                    />
                  )
                }
              />

              {selectedProviderIsPublic && (
                <Controller
                  name="publicEndpoint"
                  control={control}
                  render={({ field, fieldState }) => (
                    <Input
                      label="Endpoint"
                      description="Leave empty for AWS."
                      value={field.value ?? ""}
                      onChange={field.onChange}
                      onBlur={field.onBlur}
                      name={field.name}
                      placeholder="https://mirror.example.com"
                      size="lg"
                      errorMessage={fieldState.error?.message}
                    />
                  )}
                />
              )}

              <Controller
                name="prefix"
                control={control}
                render={({ field, fieldState }) => (
                  <Input
                    label="Prefix"
                    description="Optional path prefix within the bucket."
                    value={field.value ?? ""}
                    onChange={field.onChange}
                    onBlur={field.onBlur}
                    name={field.name}
                    placeholder="path/prefix"
                    size="lg"
                    errorMessage={fieldState.error?.message}
                  />
                )}
              />

              <Controller
                name="name"
                control={control}
                render={({ field, fieldState }) => (
                  <Input
                    label="Name"
                    description="A friendly name, auto-suggested from the bucket."
                    value={field.value}
                    onChange={(val) => {
                      if (!isAutoUpdatingName.current) userEditedName.current = true;
                      field.onChange(val);
                    }}
                    onBlur={field.onBlur}
                    name={field.name}
                    placeholder="my-connection"
                    size="lg"
                    errorMessage={fieldState.error?.message}
                  />
                )}
              />
            </Fieldset>
          )}

          {currentStep === 1 && (
            <Fieldset>
              <div className="flex flex-col gap-(--spacing-4)">
                {fields.map((field, index) => {
                  const grant = grantsValue?.[index];
                  const grantScope = grant?.scope ?? "";
                  const grantLevel = grant?.accessLevel ?? "";
                  const grantError = serverErrors?.[`grants.${index}.accessLevel`]?.[0];
                  const hint = levelHint(grantScope);
                  const levelItems: SelectItem[] = levelsForGrant(
                    catalog,
                    providerConnectionId,
                    grantScope,
                    bucketRowId,
                  ).map((level) => ({
                    id: level,
                    name: ACCESS_LEVEL_LABELS[level],
                  }));

                  return (
                    <div
                      key={field.id}
                      className="flex flex-col gap-(--spacing-2) rounded-(--border-radius-md) border border-border p-(--spacing-3)"
                    >
                      <Controller
                        name={`grants.${index}.scope` as const}
                        control={control}
                        render={({ field: scopeField, fieldState: scopeFieldState }) => (
                          <Select
                            label={index === 0 ? "Share with group" : undefined}
                            description={
                              index === 0 ? "Who can access this connection." : undefined
                            }
                            items={scopeItems}
                            selectedKey={scopeField.value || null}
                            onSelectionChange={(key) => scopeField.onChange(key)}
                            renderItem={(item) => <ScopePill scope={item.id} />}
                            errorMessage={scopeFieldState.error?.message}
                          />
                        )}
                      />

                      {bucketSource === "portal" && !bucketHasRoles && bucketName ? (
                        <Banner variant="warning" title="No storage roles for this bucket">
                          The provider catalog lists no storage roles for this bucket. Ask an
                          administrator to complete the storage onboarding before granting access.
                        </Banner>
                      ) : (
                        <div
                          className={[
                            "flex flex-col gap-(--spacing-2)",
                            hint ? "opacity-60" : "",
                          ].join(" ")}
                        >
                          <Controller
                            name={`grants.${index}.accessLevel` as const}
                            control={control}
                            render={({ field: levelField, fieldState: levelFieldState }) => (
                              <Select
                                label="Access level"
                                description="The permissions this group gets on the data."
                                items={levelItems}
                                isDisabled={hint !== undefined}
                                selectedKey={grantLevel || null}
                                onSelectionChange={(key) => levelField.onChange(key)}
                                errorMessage={levelFieldState.error?.message ?? grantError}
                              />
                            )}
                          />
                          {hint && <GrantLevelHint hint={hint} />}
                        </div>
                      )}

                      {fields.length > 1 && (
                        <Button
                          variant="ghost"
                          type="button"
                          onPress={() => remove(index)}
                          className="self-start"
                        >
                          Remove grant
                        </Button>
                      )}
                    </div>
                  );
                })}

                <Button
                  variant="ghost"
                  type="button"
                  onPress={() => append({ scope: "", accessLevel: "read-only" as const })}
                  className="self-start"
                >
                  Add grant
                </Button>

                {adminScopes.length === 0 && (
                  <Description size="sm">
                    You have no admin scopes — ask an administrator to grant you group access.
                  </Description>
                )}
              </div>
            </Fieldset>
          )}

          {currentStep === LAST_STEP && (
            <div>
              <p className="mb-(--spacing-2) text-(length:--font-size-sm) font-medium text-foreground">
                Summary
              </p>
              <div
                className={[
                  "rounded-(--border-radius-md)",
                  "border border-border",
                  "bg-card",
                  "p-(--spacing-4)",
                ].join(" ")}
              >
                <dl className="flex flex-col gap-(--spacing-2) text-(length:--font-size-sm)">
                  <SummaryRow label="Name" value={nameValue ?? ""} />
                  <SummaryRow label="Bucket" value={bucketName ?? ""} />
                  {prefix && <SummaryRow label="Prefix" value={prefix} />}
                  <SummaryList label="Grants" values={grantSummary} />
                </dl>
              </div>
            </div>
          )}

          <FormWizardNav
            onNext={handleNext}
            isSubmitting={isSubmitting}
            submitLabel={isEditMode ? "Save Changes" : "Add Connection"}
          />
        </form>
      </div>
    </FormWizard>
  );
};
