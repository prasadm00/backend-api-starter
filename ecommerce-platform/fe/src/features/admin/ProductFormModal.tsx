import { useEffect } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useAppDispatch } from "@/app/hooks";
import { applyServerErrors } from "@/lib/formErrors";
import { Button } from "@/components/ui/Button";
import { Field, TextAreaField } from "@/components/ui/Field";
import { Modal } from "@/components/ui/Modal";
import { CURRENCIES, type Product } from "@/types/api";
import {
  useCreateProductMutation,
  useUpdateProductMutation,
} from "@/features/products/productsApi";
import { toast } from "@/features/ui/uiSlice";

// Mirrors be/src/modules/products/product.schema.ts
const productSchema = z.object({
  name: z.string().trim().min(2, "At least 2 characters").max(120, "Too long"),
  description: z.string().max(1000, "Too long"),
  price: z
    .number({ error: "Enter a price" })
    .positive("Must be greater than 0")
    .refine((n) => Math.round(n * 100) === n * 100, "At most 2 decimal places"),
  currency: z.enum(CURRENCIES),
  stock: z
    .number({ error: "Enter a quantity" })
    .int("Whole numbers only")
    .min(0, "Cannot be negative"),
});
type ProductValues = z.infer<typeof productSchema>;
const FIELDS = ["name", "description", "price", "currency", "stock"] as const;

const EMPTY: ProductValues = { name: "", description: "", price: 0, currency: "USD", stock: 0 };

interface Props {
  open: boolean;
  /** null = create mode */
  product: Product | null;
  onClose: () => void;
}

/** One form for create AND edit; on edit only the changed fields are sent (PATCH). */
export function ProductFormModal({ open, product, onClose }: Props) {
  const dispatch = useAppDispatch();
  const [createProduct] = useCreateProductMutation();
  const [updateProduct] = useUpdateProductMutation();
  const isEdit = !!product;

  const {
    register,
    handleSubmit,
    reset,
    setError,
    formState: { errors, isSubmitting, isDirty, dirtyFields },
  } = useForm<ProductValues>({ resolver: zodResolver(productSchema), defaultValues: EMPTY });

  // Re-seed the form whenever the modal opens for a different product.
  useEffect(() => {
    if (!open) return;
    reset(
      product
        ? {
            name: product.name,
            description: product.description,
            price: product.price,
            currency: product.currency,
            stock: product.stock,
          }
        : EMPTY,
    );
  }, [open, product, reset]);

  const onSubmit = async (values: ProductValues) => {
    try {
      if (product) {
        const patch = Object.fromEntries(
          FIELDS.filter((f) => dirtyFields[f]).map((f) => [f, values[f]]),
        ) as Partial<ProductValues>;
        await updateProduct({ id: product.id, patch }).unwrap();
        dispatch(toast.success("Product updated"));
      } else {
        await createProduct(values).unwrap();
        dispatch(toast.success("Product created"));
      }
      onClose();
    } catch (err) {
      applyServerErrors(err, setError, FIELDS);
    }
  };

  return (
    <Modal
      open={open}
      title={isEdit ? "Edit product" : "New product"}
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isSubmitting}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="product-form"
            loading={isSubmitting}
            disabled={isEdit && !isDirty}
          >
            {isEdit ? "Save changes" : "Create product"}
          </Button>
        </>
      }
    >
      <form id="product-form" onSubmit={handleSubmit(onSubmit)} noValidate className="stack">
        {errors.root?.server && (
          <div className="callout callout-danger" role="alert">
            {errors.root.server.message}
          </div>
        )}
        <Field label="Name" error={errors.name?.message} {...register("name")} />
        <TextAreaField
          label="Description"
          rows={3}
          error={errors.description?.message}
          {...register("description")}
        />
        <div className="row">
          <Field
            label="Price"
            type="number"
            step="0.01"
            min="0"
            inputMode="decimal"
            error={errors.price?.message}
            {...register("price", { valueAsNumber: true })}
          />
          <div className="field">
            <label htmlFor="currency">Currency</label>
            <select id="currency" {...register("currency")}>
              {CURRENCIES.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </div>
          <Field
            label="Available stock"
            type="number"
            step="1"
            min="0"
            inputMode="numeric"
            error={errors.stock?.message}
            {...register("stock", { valueAsNumber: true })}
          />
        </div>
      </form>
    </Modal>
  );
}
